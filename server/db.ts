import pg from "pg";
import { env } from "./config";

const { Pool } = pg;

function conn(role: string, max: number) {
  const isAuth = role === env.db.authUser;
  return {
    host: env.db.host,
    port: env.db.port,
    database: env.db.database,
    user: role,
    password: isAuth ? env.db.authPassword : env.db.appPassword,
    max,
    ssl: env.db.ssl ? { rejectUnauthorized: false } : undefined,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    application_name: isAuth ? "rboard-api-auth" : "rboard-api-app",
  };
}

/** Pouze pro autentizaci a systémové operace (sessions, users). Obchází RLS. */
export const authPool = new Pool(conn(env.db.authUser, env.db.poolAuth));
/** Aplikační provoz – RLS je vynuceno nastavením app.is_admin / app.client_id. */
const appPool = new Pool(conn(env.db.appUser, env.db.poolApp));
/**
 * Vlastní pool jen pro advisory zámky transakcí (`withCommercialLock`).
 * Zámek drží spojení po celou dobu kritické sekce, která uvnitř dál
 * dotazuje přes auth/app pooly – sdílení poolu by při souběhu zámek
 * zasekl: čekající spojení by vyčerpala pool, ze kterého první držitel
 * potřebuje další dotaz. Oddělený pool tomu zabraňuje.
 */
export const lockPool = new Pool(conn(env.db.authUser, 10));

authPool.on("error", (error) => console.error("[db:auth] nečekaná chyba klienta:", error.message));
appPool.on("error", (error) => console.error("[db:app] nečekaná chyba klienta:", error.message));
lockPool.on("error", (error) => console.error("[db:lock] nečekaná chyba klienta:", error.message));

export type TenantContext = {
  userId: string;
  role: "admin" | "client";
  clientId: string | null;
};

export type QueryFn = <R extends pg.QueryResultRow = pg.QueryResultRow>(
  sql: string,
  params?: unknown[],
) => Promise<R[]>;

export async function withTenant<T>(ctx: TenantContext, fn: (q: QueryFn) => Promise<T>): Promise<T> {
  const client = await appPool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `SELECT set_config('app.is_admin', $1, true),
              set_config('app.client_id', $2, true),
              set_config('app.user_id', $3, true)`,
      [ctx.role === "admin" ? "true" : "false", ctx.clientId ?? "", ctx.userId],
    );
    // Jeden pg klient neumí paralelní dotazy, a `withTenant` často volá
    // více dotazů přes Promise.all. Řadíme je do fronty za sebou.
    let queue: Promise<unknown> = Promise.resolve();
    const q: QueryFn = <R extends pg.QueryResultRow = pg.QueryResultRow>(sql: string, params: unknown[] = []) => {
      const run = queue.then(async () => {
        const res = await client.query<R>(sql, params as unknown[]);
        return res.rows;
      });
      queue = run.catch(() => {});
      return run;
    };
    const result = await fn(q);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function one<R extends pg.QueryResultRow = pg.QueryResultRow>(
  q: QueryFn,
  sql: string,
  params: unknown[] = [],
): Promise<R | null> {
  const rows = await q<R>(sql, params);
  return rows[0] ?? null;
}

/**
 * Transakce pod servisní rolí (mimo RLS).
 *
 * Používá se tam, kde musí vzniknout několik řádků najednou napříč rolemi –
 * typicky klient + jeho přihlašovací účet + rozpočtová konfigurace. Kdyby
 * kterýkoliv krok selhal, nesmí zůstat klient bez účtu nebo bez sazeb.
 */
export async function withAuthTransaction<T>(fn: (q: QueryFn) => Promise<T>): Promise<T> {
  const client = await authPool.connect();
  try {
    await client.query("BEGIN");
    const q: QueryFn = async <R extends pg.QueryResultRow = pg.QueryResultRow>(sql: string, params: unknown[] = []) => {
      const res = await client.query<R>(sql, params as unknown[]);
      return res.rows;
    };
    const result = await fn(q);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Ukončí oba pooly. Používá se při graceful shutdownu: bez toho zůstanou
 * spojení otevřená až do tvrdého `process.exit` a Postgres je musí uklidit
 * timeoutem. Chyby se polykají – při ukončení už nemá smysl je řešit.
 */
export async function closePools(): Promise<void> {
  await Promise.allSettled([authPool.end(), appPool.end(), lockPool.end()]);
}
