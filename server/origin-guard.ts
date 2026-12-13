/**
 * Kontrola původu (Origin) u požadavků, které mění stav.
 *
 * Session cookie je `SameSite=Lax`, takže běžný cross-site POST cookie
 * nepošle. Zbývá ale scénář, kdy útočí stránka na stejné registrovatelné
 * doméně (jiný subjekt na `*.example.cz`, převzatá subdoména) – pro prohlížeč
 * je to same-site a cookie pošle. Proto se u POST/PATCH/PUT/DELETE ověřuje
 * hlavička `Origin`, pokud ji prohlížeč poslal.
 *
 * Pravidla:
 *   * `Origin` chybí (curl, server-to-server, webhook) → necháme projít,
 *     protože bez cookie stejně nic nezmění a podpis/webhook má vlastní kontrolu.
 *   * `Origin` je v seznamu povolených → projde.
 *   * `Origin` je jiný → 403, dřív než se cokoli zapíše.
 *
 * Povolené hodnoty: `RBOARD_PUBLIC_URL` a volitelně `RBOARD_TRUSTED_ORIGINS`
 * (čárkou oddělený seznam). Tím se konečně naplňuje konfigurace, která byla
 * v `.env.example` popsaná, ale kód ji ignoroval.
 */

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export function parseOrigins(...values: Array<string | undefined>): Set<string> {
  const origins = new Set<string>();
  for (const value of values) {
    if (!value) continue;
    for (const raw of value.split(",")) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      try {
        origins.add(new URL(trimmed).origin);
      } catch {
        // Neplatný záznam se ignoruje – server kvůli překlepu v .env nespadne.
      }
    }
  }
  return origins;
}

export function isAllowedOrigin(origin: string | undefined, allowed: Set<string>): boolean {
  if (!origin) return true;
  return allowed.has(origin);
}

/**
 * Same-origin se pozná podle hlavičky `Host`. Za reverse proxy (Caddy, preview)
 * se veřejná adresa v `Origin` liší od `RBOARD_PUBLIC_URL`, ale pořád jde
 * o tutéž stránku – bez tohoto pravidla by se rozbilo i běžné přihlášení.
 */
export function isSameOrigin(origin: string | undefined, host: string | undefined): boolean {
  if (!origin || !host) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

export function isStateChanging(method: string | undefined): boolean {
  return !SAFE_METHODS.has((method ?? "GET").toUpperCase());
}
