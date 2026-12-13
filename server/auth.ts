import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import { authPool } from "./db";

const SESSION_COOKIE = "rboard_session";
const SESSION_DAYS = 7;

export type Role = "admin" | "client";

export type SessionUser = {
  id: string;
  email: string;
  name: string;
  role: Role;
  clientId: string | null;
  clientName: string | null;
  /**
   * Klíče zapnutých prémiových funkcí (`activity_center`, …).
   *
   * Slouží jen k vykreslení menu – o přístupu k datům rozhoduje backend
   * u každého endpointu znovu. Administrátor má prázdný seznam, protože
   * prémiové funkce jsou klientské.
   */
  features: string[];
};

declare global {
  namespace Express {
    interface Request {
      user?: SessionUser;
    }
  }
}

import { hashPassword, verifyPassword } from "./password";
import { featureStateSql, isProduction } from "./features";

export { hashPassword, verifyPassword };

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

export async function createSession(userId: string, userAgent: string | undefined) {
  const token = randomBytes(32).toString("base64url");
  const expires = new Date(Date.now() + SESSION_DAYS * 86400_000);
  await authPool.query(
    `INSERT INTO sessions (id, user_id, token_hash, expires_at, user_agent)
     VALUES ($1, $2, $3, $4, $5)`,
    [randomUUID(), userId, hashToken(token), expires, userAgent?.slice(0, 200) ?? null],
  );
  await authPool.query(`UPDATE users SET last_login_at = now() WHERE id = $1`, [userId]);
  return { token, expires };
}

export function setSessionCookie(res: Response, token: string, expires: Date) {
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    expires,
  });
}

export function clearSessionCookie(res: Response) {
  res.clearCookie(SESSION_COOKIE, { path: "/" });
}

export async function destroySession(token: string | undefined) {
  if (!token) return;
  await authPool.query(`DELETE FROM sessions WHERE token_hash = $1`, [hashToken(token)]);
}

export function sessionToken(req: Request) {
  const raw = req.headers.cookie ?? "";
  for (const part of raw.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === SESSION_COOKIE) return decodeURIComponent(rest.join("="));
  }
  return undefined;
}

type UserRow = {
  id: string;
  email: string;
  name: string;
  role: Role;
  client_id: string | null;
  client_name: string | null;
  features: string[] | null;
  simulated_features: string[] | null;
};

export async function loadSessionUser(token: string | undefined): Promise<SessionUser | null> {
  if (!token) return null;
  const { rows } = await authPool.query<UserRow>(
    `SELECT u.id, u.email, u.name, u.role, u.client_id, c.company_name AS client_name,
            -- Jen funkce, které klient smí vidět: zapnuté administrátorem,
            -- implementované a nakonfigurované. Pravidla jsou v jediném místě
            -- (server/features.ts), aby se menu nerozešlo s gate na API.
            coalesce((
              SELECT array_agg(f.key ORDER BY f.sort_order, f.key)
                -- LATERAL je nutné: poddotaz se odkazuje na u.client_id
                -- z vnějšího dotazu. Bez něj by spojení selhalo.
                FROM LATERAL (${featureStateSql("u.client_id")}) f
               WHERE f.enabled AND f.implemented AND f.configured
                 -- simulation_only funkce nikdy nejsou operational; do menu
                 -- se dostanou jen jako simulace (druhý dotaz níže).
                 AND NOT f.simulation_only
            ), '{}') AS features,
            -- Simulační režim je oddělený od stavu configured. Sem se dostane jen
            -- demo klient a jen v neprodukčním prostředí; rozhoduje o tom
            -- TypeScript níže, protože SQL nezná NODE_ENV.
            -- Pravidla musí odpovídat simulationEligible v server/features.ts;
            -- jinak se menu rozejde s gate na API. Kanály simulují jen při
            -- chybějící produkční bráně, automatizace vždy (jsou
            -- simulation_only a živý režim nemají).
            coalesce((
              SELECT array_agg(f.key ORDER BY f.sort_order, f.key)
                FROM LATERAL (${featureStateSql("u.client_id")}) f
               WHERE f.enabled AND f.implemented
                 AND c.data_origin = 'mock'
                 AND (
                   (f.integration IN ('sms', 'whatsapp', 'outbound') AND NOT f.configured)
                   OR (f.integration = 'automation' AND f.simulation_only)
                 )
            ), '{}') AS simulated_features
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       LEFT JOIN clients c ON c.id = u.client_id
      WHERE s.token_hash = $1 AND s.expires_at > now() AND u.status = 'active'`,
    [hashToken(token)],
  );
  const row = rows[0];
  if (!row) return null;
  const features = row.features ?? [];
  if (!isProduction() && row.role === "client") {
    for (const key of row.simulated_features ?? []) {
      if (!features.includes(key)) features.push(key);
    }
  }
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role,
    clientId: row.client_id,
    clientName: row.client_name,
    features,
  };
}

export function requireUser(req: Request, res: Response, next: NextFunction) {
  if (!req.user) {
    res.status(401).json({ error: "Přihlášení vypršelo. Přihlaste se prosím znovu." });
    return;
  }
  next();
}

export function requireAdmin(req: Request, res: Response, next: NextFunction) {
  if (!req.user) {
    res.status(401).json({ error: "Přihlášení vypršelo. Přihlaste se prosím znovu." });
    return;
  }
  if (req.user.role !== "admin") {
    res.status(403).json({ error: "K této části nemáte oprávnění." });
    return;
  }
  next();
}

export function requireClient(req: Request, res: Response, next: NextFunction) {
  if (!req.user) {
    res.status(401).json({ error: "Přihlášení vypršelo. Přihlaste se prosím znovu." });
    return;
  }
  if (req.user.role !== "client" || !req.user.clientId) {
    res.status(403).json({ error: "K této části nemáte oprávnění." });
    return;
  }
  next();
}

/** Jednoduchý in-memory rate limit pro přihlášení (na instanci serveru). */
const attempts = new Map<string, { count: number; resetAt: number }>();
export function loginBlocked(key: string) {
  const entry = attempts.get(key);
  if (!entry) return false;
  if (Date.now() > entry.resetAt) {
    attempts.delete(key);
    return false;
  }
  return entry.count >= 8;
}
export function noteFailedLogin(key: string) {
  const now = Date.now();
  const entry = attempts.get(key) ?? { count: 0, resetAt: now + 10 * 60_000 };
  entry.count += 1;
  attempts.set(key, entry);
}
export function clearFailedLogins(key: string) {
  attempts.delete(key);
}
