import express from "express";
import cookieParser from "cookie-parser";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { env } from "./config";
import { loadSessionUser, sessionToken } from "./auth";
import { authPool, closePools } from "./db";
import { log, requestLogger } from "./logger";
import { queueStats } from "./queue";
import { adminRouter } from "./routes/admin";
import { automationsRouter } from "./routes/automations";
import { appointmentsRouter, crmRouter } from "./routes/scheduling";
import { portalAppointmentsRouter, portalHandoffsRouter } from "./routes/portal-scheduling";
import { startAutomationTicker } from "./automations/ticker";
import { demoAccountsRouter, authRouter } from "./routes/auth";
import { portalRouter } from "./routes/portal";
import { pricingAdminRouter, pricingPortalRouter } from "./routes/pricing";
import { webhookRouter } from "./routes/webhooks";
import { seed } from "./seed";
import { createJsonErrorHandler } from "./http-errors";
import { isAllowedOrigin, isSameOrigin, isStateChanging, parseOrigins } from "./origin-guard";

const app = express();
app.disable("x-powered-by");
// Za reverse proxy (Caddy/Nginx) potřebujeme správnou IP pro rate limiting.
app.set("trust proxy", 1);

/**
 * Raw bajty těla potřebuje jen Vapi webhook (podpis se počítá z přesného
 * obsahu). Ukládáme je pro všechny JSON požadavky – je to pár bajtů navíc
 * a webhook pak nemusí mít vlastní parser, který by obcházel ostatní middleware.
 */
app.use(
  express.json({
    limit: "5mb",
    verify: (req, _res, buf) => {
      (req as express.Request & { rawBody?: Buffer }).rawBody = Buffer.from(buf);
    },
  }),
);
app.use(cookieParser());

app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");  res.setHeader("Referrer-Policy", "same-origin");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Permissions-Policy", "geolocation=(), microphone=(), camera=()");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  if (env.cookies.secure) {
    res.setHeader("Strict-Transport-Security", "max-age=15552000; includeSubDomains");
  }
  // CSP: bez externích skriptů a fontů – aplikace je plně self-hosted.
  res.setHeader(
    "Content-Security-Policy",
    [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline'",
      "font-src 'self' data:",
      "img-src 'self' data:",
      "connect-src 'self'",
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "form-action 'self'",
    ].join("; "),
  );
  next();
});

/**
 * Cross-site zápisy: prohlížeč posílá `Origin` u POST/PATCH/PUT/DELETE.
 * SameSite=Lax kryje cizí domény, ne stejnou registrovatelnou doménu; tato
 * kontrola proto odmítne zápis z nepovoleného původu dřív, než se cokoli uloží.
 * Požadavky bez `Origin` (curl, webhook, server-to-server) projdou – bez
 * session cookie nic nezmění a webhook má vlastní podpis.
 */
const allowedOrigins = parseOrigins(env.publicUrl, process.env.RBOARD_TRUSTED_ORIGINS);
app.use("/api", (req, res, next) => {
  // Same-origin podle `Host` kryje preview i reverse proxy, kde se veřejná
  // adresa liší od RBOARD_PUBLIC_URL.
  if (
    !isStateChanging(req.method) ||
    isAllowedOrigin(req.headers.origin, allowedOrigins) ||
    isSameOrigin(req.headers.origin, req.headers.host)
  ) {
    next();
    return;
  }
  res.status(403).json({ error: "Požadavek přišel z nepovoleného původu." });
});

/**
 * Stav fronty je součást zdraví aplikace: když worker umře, rozpočtová
 * pozastavení se přestanou doručovat do Vapi, i když API i databáze jedou.
 * Health proto vrací i `worker`, ale zůstává 200 – rozbitá fronta nemá
 * shazovat web, jen být vidět (a `/readyz` na ni upozorní).
 */
async function queueHealth() {
  try {
    const { rows } = await authPool.query<{ pending: string; oldest: string | null }>(
      `SELECT count(*) FILTER (WHERE status = 'pending') AS pending,
              to_char(min(run_at) FILTER (WHERE status = 'pending'), 'YYYY-MM-DD"T"HH24:MI:SSOF') AS oldest
         FROM jobs`,
    );
    const pending = Number(rows[0]?.pending ?? 0);
    const oldest = rows[0]?.oldest ?? null;
    const stuck = oldest ? Date.now() - new Date(oldest).getTime() > 15 * 60_000 : false;
    return { pending, oldest, state: stuck ? "lagging" : pending > 0 ? "active" : "idle" };
  } catch {
    return { pending: 0, oldest: null, state: "unknown" };
  }
}

app.get("/healthz", async (_req, res) => {
  try {
    const started = Date.now();
    await authPool.query("SELECT 1");
    res.json({
      status: "ok",
      database: "up",
      latencyMs: Date.now() - started,
      queue: await queueHealth(),
      version: process.env.RBOARD_VERSION ?? "dev",
    });
  } catch {
    res.status(503).json({ status: "degraded", database: "down" });
  }
});

app.get("/readyz", async (_req, res) => {
  try {
    await authPool.query("SELECT 1");
    const { rows } = await authPool.query<{ count: string }>(
      `SELECT count(*) FROM information_schema.tables WHERE table_name = 'schema_migrations'`,
    );
    const migrated = Number(rows[0]?.count ?? 0) === 1;
    const queue = await queueHealth();
    // Zpožděná fronta = úlohy se nevyzvedávají, i když DB jede.
    const ready = migrated && queue.state !== "lagging";
    res.status(ready ? 200 : 503).json({
      status: migrated ? (ready ? "ready" : "queue_lagging") : "migrations_pending",
      queue,
    });
  } catch {
    res.status(503).json({ status: "not_ready" });
  }
});

app.use("/api", requestLogger());
app.get("/api/health", async (_req, res) => {
  try {
    await authPool.query("SELECT 1");
    res.json({ ok: true, database: "up", worker: env.worker.enabled ? "inline" : "external" });
  } catch {
    res.status(503).json({ ok: false, database: "down" });
  }
});

// Session middleware – načte uživatele pro všechny API cesty.
app.use("/api", async (req, _res, next) => {
  try {
    req.user = (await loadSessionUser(sessionToken(req))) ?? undefined;
    next();
  } catch (error) {
    next(error);
  }
});

app.use("/api/auth", authRouter);
app.use("/api", demoAccountsRouter);
app.use("/api/admin/automations", automationsRouter);
app.use("/api/admin/pricing", pricingAdminRouter);
app.use("/api/admin/appointments", appointmentsRouter);
app.use("/api/admin/crm", crmRouter);
app.use("/api/admin", adminRouter);
app.use("/api/portal/appointments", portalAppointmentsRouter);
app.use("/api/portal/handoffs", portalHandoffsRouter);
app.use("/api/portal/commercial", pricingPortalRouter);
app.use("/api/portal", portalRouter);
// Webhook poskytovatele: ověřuje se podpisem, ne session. Mountuje se až po
// session middleware, ale ten pro tuto cestu jen zjistí (neexistující)
// uživatele – přístup hlídá podpis uvnitř routeru.
app.use("/api/webhooks", webhookRouter);

// Provozní přehled pro administrátora.
app.get("/api/admin/system", async (req, res, next) => {
  try {
    if (req.user?.role !== "admin") {
      res.status(403).json({ error: "K této části nemáte oprávnění." });
      return;
    }
    const { rows } = await authPool.query<{ version: string; applied_at: string }>(
      `SELECT version, applied_at FROM schema_migrations ORDER BY version`,
    );
    res.json({
      environment: env.nodeEnv,
      version: process.env.RBOARD_VERSION ?? "dev",
      migrations: rows,
      queue: await queueStats(),
      database: { host: env.db.host, database: env.db.database, ssl: env.db.ssl },
    });
  } catch (error) {
    next(error);
  }
});

app.use("/api", (_req, res) => {
  res.status(404).json({ error: "Endpoint neexistuje." });
});

// Produkční build servírujeme ze stejného procesu (reverse proxy před ním řeší HTTPS).
// Soubor leží v server/, takže kořen projektu (a dist/) je o dvě úrovně výš.
// Pozor: fileURLToPath(".") vrací cestu s koncovým lomítkem, proto dirname.
const dist = resolve(dirname(fileURLToPath(import.meta.url)), "..", "dist");
if (existsSync(dist)) {
  app.use(
    express.static(dist, {
      index: false,
      maxAge: "1y",
      setHeaders: (res, path) => {
        if (path.endsWith("index.html")) res.setHeader("Cache-Control", "no-cache, must-revalidate");
      },
    }),
  );
  // Pozor: absolutní cesta v res.sendFile se pod Bunem chová nespolehlivě,
  // proto předáváme relativní název a kořen zvlášť.
  app.get("/{*splat}", (_req, res, next) => {
    // index.html se nikdy necachuje – jinak by klient po updatu dostal starý build.
    res.sendFile("index.html", { root: dist, cacheControl: false, etag: false }, (error) => {
      if (error) next(error);
    });
  });
}

app.use(createJsonErrorHandler());

const port = env.port;

async function start() {
  await authPool.query("SELECT 1");
  // Demo data jen když je explicitně povolená konfigurace a jde o vývoj.
  if (env.seedDemo) await seed();
  const server = app.listen(port, "0.0.0.0", () => {
    log.info("rBoard API naslouchá", { port, env: env.nodeEnv, publicUrl: env.publicUrl });
    // Jen vývoj: v produkci spouští workflow worker.
    startAutomationTicker();
  });
  const shutdown = (signal: string) => {
    log.info("ukončuji server", { signal });
    server.close(() => {
      // Zavřít i aplikační pool – jinak by spojení visela do tvrdého exitu.
      void closePools().then(() => process.exit(0));
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

start().catch((error) => {
  log.error("server se nepodařilo spustit", { error: error instanceof Error ? error.message : String(error) });
  process.exit(1);
});
