/**
 * Společný testovací server.
 *
 * Jeden Express server pro celou sadu – HTTP testy tak nemusí pokaždé
 * otevírat port. Přihlášení je vlastní testovací admin, nikoliv demo účet,
 * a databáze je izolovaná `rboard_test`.
 */
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { authPool } from "./helpers";
import { hashPassword } from "../server/password";

export type TestServer = {
  baseUrl: string;
  cookie: string;
  adminId: string;
  close: () => Promise<void>;
};

let cached: Promise<TestServer> | null = null;

export function startTestServer(): Promise<TestServer> {
  cached ??= createServer();
  return cached;
}

async function createServer(): Promise<TestServer> {
  const express = (await import("express")).default;
  const cookieParser = (await import("cookie-parser")).default;
  const { adminRouter } = await import("../server/routes/admin");
  const { authRouter } = await import("../server/routes/auth");
  const { portalRouter } = await import("../server/routes/portal");
  const { appointmentsRouter, crmRouter } = await import("../server/routes/scheduling");
  const { portalAppointmentsRouter, portalHandoffsRouter } = await import(
    "../server/routes/portal-scheduling"
  );
  const { webhookRouter } = await import("../server/routes/webhooks");
  const { pricingAdminRouter, pricingPortalRouter } = await import("../server/routes/pricing");
  const { loadSessionUser, sessionToken } = await import("../server/auth");

  const app = express();
  app.use((req, res, next) => {
    // Webhook si tělo přečte sám (raw) – JSON parser by ho spotřeboval.
    if (req.path === "/api/webhooks/vapi") return next();
    express.json()(req, res, next);
  });
  app.use(cookieParser());
  app.use("/api", async (req, _res, next) => {
    req.user = (await loadSessionUser(sessionToken(req))) ?? undefined;
    next();
  });
  app.use("/api/auth", authRouter);
  app.use("/api/admin", adminRouter);
  app.use("/api/admin/appointments", appointmentsRouter);
  app.use("/api/admin/crm", crmRouter);
  app.use("/api/portal/appointments", portalAppointmentsRouter);
  app.use("/api/portal/handoffs", portalHandoffsRouter);
  app.use("/api/admin/pricing", pricingAdminRouter);
  app.use("/api/portal/commercial", pricingPortalRouter);
  app.use("/api/portal", portalRouter);
  // Webhook router potřebuje raw body pro ověření podpisu.
  app.use((req, _res, next) => {
    if (req.path === "/api/webhooks/vapi") {
      let data = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => (data += chunk));
      req.on("end", () => {
        (req as typeof req & { rawBody?: Buffer }).rawBody = Buffer.from(data);
        try {
          req.body = data ? JSON.parse(data) : {};
        } catch {
          req.body = {};
        }
        next();
      });
      return;
    }
    next();
  });
  app.use("/api/webhooks", webhookRouter);
  app.use(
    (
      error: unknown,
      _req: import("express").Request,
      res: import("express").Response,
      _next: import("express").NextFunction,
    ) => {
      res.status(500).json({ error: "test-server-error", detail: error instanceof Error ? error.message : String(error) });
    },
  );

  const server: Server = await new Promise((resolve) => {
    const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const email = `test-admin-${randomUUID().slice(0, 8)}@example.test`;
  const passwordHash = await hashPassword("TestAdmin123!");
  const created = await authPool.query<{ id: string }>(
    `INSERT INTO users (email, password_hash, name, role) VALUES ($1,$2,'Test Admin','admin') RETURNING id`,
    [email, passwordHash],
  );
  const adminId = created.rows[0].id;

  const login = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password: "TestAdmin123!" }),
  });
  if (login.status !== 200) throw new Error(`Testovací admin se nepřihlásil (${login.status}).`);
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
  if (!cookie.includes("rboard_session=")) throw new Error("Přihlášení nevrátilo session cookie.");

  return {
    baseUrl,
    cookie,
    adminId,
    close: async () => {
      await authPool.query(`DELETE FROM sessions WHERE user_id = $1`, [adminId]).catch(() => {});
      await authPool.query(`DELETE FROM users WHERE id = $1`, [adminId]).catch(() => {});
      await new Promise<void>((resolve) => server.close(() => resolve()));
      cached = null;
    },
  };
}
