/**
 * Pomocné funkce pro testy.
 *
 * Všechna testovací data mají prefix `test-` a existují jen v `rboard_test`.
 * Každý test dostane vlastního klienta, takže se testy navzájem neovlivňují.
 */
import { randomUUID } from "node:crypto";
import { authPool, one, withTenant, type QueryFn, type TenantContext } from "../server/db";

export const adminCtx: TenantContext = {
  // Fiktivní admin – audit_log má FK na users, proto potřebujeme reálného uživatele.
  userId: "",
  role: "admin",
  clientId: null,
};

/**
 * Založí testovacího klienta + asistenta a vrátí jejich ID.
 *
 * Když se předá `password`, vznikne i přihlašovací účet. Bez něj klient
 * existuje jen jako datový záznam – to stačí pro testy rozpočtu a RLS,
 * ale portálové testy se musí přihlásit skutečným `/api/auth/login`.
 */
export async function createTestClient(options: {
  budgetCzk?: number;
  postBudgetEnabled?: boolean;
  withAssistant?: boolean;
  status?: "active" | "trial" | "paused";
  password?: string;
  /** Kolik hovorů asistentovi založit (aby seděly minuty z reálných hovorů). */
  calls?: number;
} = {}) {
  const suffix = randomUUID().slice(0, 8);
  const email = `test-${suffix}@example.test`;

  const { rows } = await authPool.query<{ id: string }>(
    `INSERT INTO clients
       (company_name, contact_name, email, phone, ico, street, city, zip,
        status, billing_model, monthly_budget_czk, post_budget_enabled, data_origin)
     VALUES ($1,$2,$3,'+420000000000','12345678','Testovací 1','Praha','11000',$4,'subscription',$5,$6,'mock')
     RETURNING id`,
    [
      `Test klient ${suffix}`,
      "Testovací kontakt",
      email,
      options.status ?? "active",
      options.budgetCzk ?? 0,
      options.postBudgetEnabled ?? false,
    ],
  );
  const clientId = rows[0].id;

  if (options.password) {
    const { hashPassword } = await import("../server/auth");
    await authPool.query(
      `INSERT INTO users (email, password_hash, name, role, client_id)
       VALUES ($1, $2, 'Testovací kontakt', 'client', $3)`,
      [email, await hashPassword(options.password), clientId],
    );
  }

  let assistantId: string | null = null;
  if (options.withAssistant !== false) {
    const assistant = await authPool.query<{ id: string }>(
      `INSERT INTO assistants (client_id, name, provider, external_id, phone_number, status, data_origin)
       VALUES ($1,$2,'vapi',$3,'+420111222333','active','mock')
       RETURNING id`,
      [clientId, `Test asistent ${suffix}`, `vapi-test-${suffix}`],
    );
    assistantId = assistant.rows[0].id;
  }

  for (let index = 0; index < (options.calls ?? 0); index += 1) {
    await authPool.query(
      `INSERT INTO calls (client_id, assistant_id, external_id, caller_number,
                          direction, started_at, duration_seconds, outcome, data_origin)
       VALUES ($1,$2,$3,'+420777000111','inbound',now(),$4,'answered','mock')`,
      [clientId, assistantId, `call-test-${suffix}-${index}`, 150],
    );
  }

  return { clientId, assistantId, email };
}

/** Uklidí klienta i všechna navázaná data. */
export async function cleanupClient(clientId: string) {
  await authPool.query(`DELETE FROM client_budget_rates WHERE client_id = $1`, [clientId]);
  await authPool.query(`DELETE FROM usage_events WHERE client_id = $1`, [clientId]);
  await authPool.query(`DELETE FROM audit_log WHERE client_id = $1`, [clientId]);
  await authPool.query(
    `DELETE FROM assistant_remote_state WHERE assistant_id IN (SELECT id FROM assistants WHERE client_id = $1)`,
    [clientId],
  );
  await authPool.query(`DELETE FROM jobs WHERE payload->>'clientId' = $1`, [clientId]);
  await authPool.query(`DELETE FROM assistants WHERE client_id = $1`, [clientId]);
  await authPool.query(`DELETE FROM clients WHERE id = $1`, [clientId]);
}

/** Použije existující admin uživatele pro audit log (nebo založí testovacího). */
export async function ensureAdminUser(): Promise<string> {
  const existing = await authPool.query<{ id: string }>(
    `SELECT id FROM users WHERE role = 'admin' ORDER BY created_at LIMIT 1`,
  );
  if (existing.rows[0]) return existing.rows[0].id;

  const { rows } = await authPool.query<{ id: string }>(
    `INSERT INTO users (email, password_hash, name, role)
     VALUES ('test-admin@example.test','x','Test Admin','admin') RETURNING id`,
  );
  return rows[0].id;
}

/** Načte použitou částku přímo z DB (ověření nezávislé na návratové hodnotě). */
export async function usageTotals(q: QueryFn, clientId: string, period?: string) {
  const row = await one<{ budget: string; post: string; total: string; count: string }>(
    q,
    `SELECT coalesce(sum(budget_amount_czk),0) AS budget,
            coalesce(sum(post_budget_amount_czk),0) AS post,
            coalesce(sum(amount_czk),0) AS total,
            count(*) AS count
       FROM usage_events
      WHERE client_id = $1
        AND ($2::text IS NULL OR budget_period = $2)`,
    [clientId, period ?? null],
  );
  return {
    budgetCzk: Number(row?.budget ?? 0),
    postBudgetCzk: Number(row?.post ?? 0),
    totalCzk: Number(row?.total ?? 0),
    count: Number(row?.count ?? 0),
  };
}

export { authPool, one, withTenant };

/** Čtecí kontext pro ověření v DB bez RLS omezení (pouze testy). */
export async function adminRead<T>(fn: (q: QueryFn) => Promise<T>) {
  return withTenant({ userId: "", role: "admin", clientId: null }, fn);
}
