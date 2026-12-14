/**
 * Ověření a validace Vapi webhooků.
 *
 * Dokumentace (docs.vapi.ai/server-url/end-of-call-report, sekce „Verify
 * requests“) popisuje dvě cesty:
 *
 *   1. HMAC credential – hlavičky `x-timestamp` a `x-signature`, podpis je
 *      HMAC-SHA256 nad `"{timestamp}.{raw body}"`. To je preferovaná varianta,
 *      protože podepisuje i tělo požadavku.
 *   2. Bearer token / `X-Vapi-Secret` – statický token v hlavičce.
 *
 * Podporujeme obě: HMAC, pokud je nastavený `VAPI_WEBHOOK_SECRET`, jinak
 * statický token (`VAPI_WEBHOOK_TOKEN`). Když není nakonfigurované nic,
 * endpoint vrací 503 – nikdy nepřijímá neověřené požadavky jen proto, že
 * „to zatím nikdo nenastavil“.
 *
 * Podpis se počítá z **raw body**, proto musí webhook dostat `express.raw`
 * a JSON se parsuje až po ověření. Kdyby se podepisovalo znovu serializované
 * JSON, jiné pořadí klíčů nebo mezery by podpis rozbily.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export type WebhookAuthConfig = {
  /** HMAC tajemství; když je prázdné, použije se statický token. */
  hmacSecret: string;
  /** Statický token pro `X-Vapi-Secret` / `Authorization: Bearer`. */
  token: string;
  /** Tolerance hodinového posunu u podpisu (ms). */
  toleranceMs: number;
};

export function webhookAuthConfig(env: NodeJS.ProcessEnv = process.env): WebhookAuthConfig {
  return {
    // `RBOARD_WEBHOOK_SECRET` je starší název z .env.example. Držíme ho jako
    // alias, aby dřív nakonfigurované instance nepřestaly ověřovat podpisy;
    // dokumentace nově vede jen `VAPI_WEBHOOK_SECRET`.
    hmacSecret: env.VAPI_WEBHOOK_SECRET ?? env.RBOARD_WEBHOOK_SECRET ?? "",
    token: env.VAPI_WEBHOOK_TOKEN ?? "",
    // Dokumentace doporučuje okno delší než celkové zpoždění opakování.
    // Neplatná hodnota (NaN, 0, záporná) nesmí okno tiše vypnout – porovnání
    // `Math.abs(...) > NaN` je vždy false a replay ochrana by beze stopy zmizela.
    toleranceMs: (() => {
      const parsed = Number(env.VAPI_WEBHOOK_TOLERANCE_MS ?? 5 * 60 * 1000);
      return Number.isFinite(parsed) && parsed > 0 ? parsed : 5 * 60 * 1000;
    })(),
  };
}

export type AuthResult =
  | { ok: true; mode: "hmac" | "token" }
  | { ok: false; status: 401 | 503; reason: string };

/** Porovnání v konstantním čase; délky se musí rovnat, jinak `timingSafeEqual` hází. */
function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/** Najde token v `X-Vapi-Secret` nebo v `Authorization: Bearer …`. */
function presentedToken(headers: Record<string, string | string[] | undefined>): string {
  const header = (name: string) => {
    const value = headers[name] ?? headers[name.toLowerCase()];
    return Array.isArray(value) ? value[0] : (value ?? "");
  };
  const secret = header("x-vapi-secret");
  if (secret) return secret;
  const authorization = header("authorization");
  if (authorization.toLowerCase().startsWith("bearer ")) return authorization.slice(7).trim();
  return "";
}

/**
 * Ověří autenticitu požadavku.
 *
 * Pořadí: HMAC (pokud je nastavený) → statický token → 503 pokud není nic
 * nakonfigurované. Neúspěch je vždy 401, nikdy se nesděluje, která část
 * podpisu neseděla.
 */
export function verifyWebhook(
  rawBody: Buffer | string,
  headers: Record<string, string | string[] | undefined>,
  config: WebhookAuthConfig = webhookAuthConfig(),
): AuthResult {
  if (!config.hmacSecret && !config.token) {
    return { ok: false, status: 503, reason: "Webhook není nakonfigurovaný." };
  }

  const body = typeof rawBody === "string" ? rawBody : rawBody.toString("utf8");

  if (config.hmacSecret) {
    const timestamp = String(headers["x-timestamp"] ?? headers["X-Timestamp"] ?? "");
    const signature = String(headers["x-signature"] ?? headers["X-Signature"] ?? "");
    if (!timestamp || !signature) return { ok: false, status: 401, reason: "Chybí podpis." };

    // Replay ochrana: starý podpis se odmítne, i když je matematicky správný.
    const stamp = Number(timestamp);
    if (!Number.isFinite(stamp)) return { ok: false, status: 401, reason: "Neplatný čas podpisu." };
    if (Math.abs(Date.now() - stamp) > config.toleranceMs) {
      return { ok: false, status: 401, reason: "Podpis je mimo povolené časové okno." };
    }

    const expected = createHmac("sha256", config.hmacSecret)
      .update(`${timestamp}.${body}`)
      .digest("hex");
    if (!safeEqual(signature, expected)) {
      return { ok: false, status: 401, reason: "Neplatný podpis." };
    }
    return { ok: true, mode: "hmac" };
  }

  if (!safeEqual(presentedToken(headers), config.token)) {
    return { ok: false, status: 401, reason: "Neplatný token." };
  }
  return { ok: true, mode: "token" };
}
