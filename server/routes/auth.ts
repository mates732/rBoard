import { Router } from "express";
import { z } from "zod";
import { env } from "../config";
import { authPool } from "../db";
import {
  clearFailedLogins,
  clearSessionCookie,
  createSession,
  destroySession,
  hashPassword,
  loginBlocked,
  loadSessionUser,
  noteFailedLogin,
  requireUser,
  sessionToken,
  setSessionCookie,
  verifyPassword,
} from "../auth";

export const authRouter = Router();

const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email(),
  password: z.string().min(1).max(200),
});

authRouter.post("/login", async (req, res, next) => {
  try {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Zadejte platný e-mail a heslo." });
      return;
    }
    const { email, password } = parsed.data;
    const key = `${email}|${req.ip}`;
    if (loginBlocked(key)) {
      res.status(429).json({ error: "Příliš mnoho pokusů. Zkuste to za 10 minut." });
      return;
    }
    const { rows } = await authPool.query<{ id: string; password_hash: string; status: string }>(
      `SELECT id, password_hash, status FROM users WHERE email = $1`,
      [email],
    );
    const user = rows[0];
    const ok = user && user.status === "active" && (await verifyPassword(password, user.password_hash));
    if (!ok) {
      noteFailedLogin(key);
      res.status(401).json({ error: "E-mail nebo heslo není správné." });
      return;
    }
    clearFailedLogins(key);
    await authPool.query(`DELETE FROM sessions WHERE user_id = $1 AND expires_at < now()`, [user.id]);
    const { token, expires } = await createSession(user.id, req.headers["user-agent"]);
    setSessionCookie(res, token, expires);
    const sessionUser = await loadSessionUser(token);
    res.json({ user: sessionUser });
  } catch (error) {
    next(error);
  }
});

authRouter.post("/logout", async (req, res, next) => {
  try {
    await destroySession(sessionToken(req));
    clearSessionCookie(res);
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

authRouter.get("/me", async (req, res, next) => {
  try {
    const user = await loadSessionUser(sessionToken(req));
    if (!user) {
      res.status(401).json({ error: "Nepřihlášeno" });
      return;
    }
    res.json({ user });
  } catch (error) {
    next(error);
  }
});

const passwordSchema = z
  .object({
    current_password: z.string().min(1),
    new_password: z.string().min(10, "Heslo musí mít alespoň 10 znaků").max(200),
  })
  .strict();

authRouter.post("/change-password", requireUser, async (req, res, next) => {
  try {
    const parsed = passwordSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Neplatné heslo." });
      return;
    }
    const { rows } = await authPool.query<{ password_hash: string }>(
      `SELECT password_hash FROM users WHERE id = $1`,
      [req.user!.id],
    );
    if (!rows[0] || !(await verifyPassword(parsed.data.current_password, rows[0].password_hash))) {
      res.status(400).json({ error: "Současné heslo není správné." });
      return;
    }
    const hash = await hashPassword(parsed.data.new_password);
    await authPool.query(`UPDATE users SET password_hash = $2 WHERE id = $1`, [req.user!.id, hash]);
    await authPool.query(`DELETE FROM sessions WHERE user_id = $1`, [req.user!.id]);
    res.json({ ok: true, message: "Heslo bylo změněno. Přihlaste se znovu." });
  } catch (error) {
    next(error);
  }
});

export const demoAccountsRouter = Router();
/** Demo přihlašovací údaje se nabízejí jen ve vývojovém režimu s demo daty.
 *  V produkci endpoint nic nevrací, aby neprozradil existující účty. */
demoAccountsRouter.get("/demo-accounts", async (_req, res, next) => {
  try {
    // V produkci se demo účty nikdy nezobrazují, ani když v DB zůstala demo data.
    if (env.isProduction) {
      res.json({ accounts: [] });
      return;
    }
    const { rows } = await authPool.query<{ email: string; role: string; company_name: string | null }>(
      `SELECT u.email, u.role, c.company_name FROM users u LEFT JOIN clients c ON c.id = u.client_id
        WHERE u.role = 'admin' OR c.data_origin = 'mock'
        ORDER BY u.role DESC, c.company_name, u.email
        LIMIT 8`,
    );
    res.json({ accounts: rows });
  } catch (error) {
    next(error);
  }
});
