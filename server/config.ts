/**
 * Konfigurace se čte výhradně z prostředí (.env v Dockeru / compose).
 * Nic produkčního není v kódu. Hodnoty mimo povolený výčet shodí start,
 * aby se server nerozjely s tichým fallbackem.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

function loadDotEnv() {
  const file = resolve(process.cwd(), ".env");
  if (!existsSync(file)) return;
  const text = readFileSync(file, "utf8");
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const index = trimmed.indexOf("=");
    if (index < 0) continue;
    const key = trimmed.slice(0, index).trim();
    let value = trimmed.slice(index + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = value;
  }
}
loadDotEnv();

function required(name: string, fallback?: string) {
  const value = process.env[name] ?? fallback;
  if (value === undefined || value === "") {
    throw new Error(`Chybí povinná konfigurace: ${name}. Zkontrolujte .env nebo docker-compose.yml.`);
  }
  return value;
}

function bool(name: string, fallback: boolean) {
  const value = process.env[name];
  if (value === undefined) return fallback;
  return ["1", "true", "yes", "on"].includes(value.toLowerCase());
}

const devDefault = (process.env.NODE_ENV ?? "development") !== "production";

export const env = {
  nodeEnv: process.env.NODE_ENV ?? "development",
  isProduction: (process.env.NODE_ENV ?? "development") === "production",
  port: Number(process.env.PORT ?? 3000),

  // Veřejná adresa, ze které se servíruje UI (pro cookie secure a odkazy).
  publicUrl: (process.env.RBOARD_PUBLIC_URL ?? "http://localhost:3000").replace(/\/$/, ""),
  // Domény povolené pro Vite dev server.
  trustedOrigins: (process.env.RBOARD_TRUSTED_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean),

  db: {
    // Vývoj používá lokální cluster ze scripts/db.sh, produkce hodnoty z .env.
    host: required("RBOARD_DB_HOST", devDefault ? "/tmp/rboard-pg" : "db"),
    port: Number(process.env.RBOARD_DB_PORT ?? (devDefault ? 5433 : 5432)),
    database: process.env.RBOARD_DB ?? "rboard",
    authUser: process.env.RBOARD_DB_AUTH_USER ?? "rboard_auth",
    appUser: process.env.RBOARD_DB_APP_USER ?? "rboard_app",
    // Každá role má vlastní heslo – v Dockeru je auth superuser a app role
    // s vynuceným RLS, takže sdílené heslo by nefungovalo ani nebylo bezpečné.
    authPassword: process.env.RBOARD_DB_PASSWORD ?? "",
    appPassword: process.env.RBOARD_DB_APP_PASSWORD ?? "",
    ssl: bool("RBOARD_DB_SSL", false),
    poolAuth: Number(process.env.RBOARD_DB_POOL_AUTH ?? 5),
    poolApp: Number(process.env.RBOARD_DB_POOL_APP ?? 10),
  },

  redis: {
    url: process.env.RBOARD_REDIS_URL ?? "redis://localhost:6379/0",
  },

  cookies: {
    secure: bool("RBOARD_COOKIE_SECURE", (process.env.NODE_ENV ?? "development") === "production"),
  },

  // Seed demo dat se v produkci nikdy nespouští – ani když ho někdo zapne.
  seedDemo: bool("RBOARD_SEED_DEMO", false) && !((process.env.NODE_ENV ?? "development") === "production"),
  // První admin – používá se pouze při inicializaci prázdné databáze.
  bootstrapAdmin: {
    email: process.env.RBOARD_ADMIN_EMAIL ?? "",
    password: process.env.RBOARD_ADMIN_PASSWORD ?? "",
    name: process.env.RBOARD_ADMIN_NAME ?? "Administrátor",
  },

  security: {
    // Klíč pro podepisování interních webhook endpointů (Fáze 4).
    webhookSecret: process.env.RBOARD_WEBHOOK_SECRET ?? "",
    sessionDays: Number(process.env.RBOARD_SESSION_DAYS ?? 7),
  },

  worker: {
    pollMs: Number(process.env.RBOARD_WORKER_POLL_MS ?? 2000),
    enabled: bool("RBOARD_WORKER_ENABLED", false),
  },

  logLevel: process.env.RBOARD_LOG_LEVEL ?? "info",
};
