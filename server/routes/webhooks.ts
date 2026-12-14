/**
 * Vapi webhook endpoint – příjem serverových zpráv.
 *
 * Umístění: `POST /api/webhooks/vapi`.
 *
 * Pořadí kroků je dané bezpečností, ne pohodlím:
 *   1. Raw body (bez parsování) – podpis se počítá z přesných bajtů.
 *   2. Ověření podpisu/tokenu (`server/vapi-webhook.ts`).
 *   3. Až potom JSON.parse a validace tvaru.
 *   4. Rychlé potvrzení 200 a zpracování.
 *
 * Zpracování je synchronní (tři dotazy), protože worker je v výchozím
 * nastavení vypnutý. Když se zápis nepovede, událost zůstane ve
 * `webhook_deliveries` ve stavu `failed` a do fronty se zařadí opakování –
 * takže se nic neztratí a jde to dohledat.
 *
 * Odpovědi:
 *   200 – přijato a zpracováno (nebo vědomě ignorováno: neznámý typ/asistent),
 *   400 – neplatné tělo,
 *   401 – neplatný podpis/token,
 *   503 – webhook není nakonfigurovaný (chybí tajemství) – nikdy ne „propustit“.
 */
import { Router, type Request, type Response } from "express";
import { verifyWebhook } from "../vapi-webhook";
import { ingestVapiMessage, scrubPayload, type VapiMessage } from "../vapi-ingest";
import { authorizeAssistantRequest } from "../pricing/call-authorization";
import { enqueue } from "../queue";
import { log } from "../logger";

export const webhookRouter = Router();

/** Tělo může být Buffer (raw) nebo už naparsovaný objekt (testy, interní volání). */
function rawBodyOf(req: Request): string | null {
  const body = (req as Request & { rawBody?: Buffer }).rawBody;
  if (Buffer.isBuffer(body)) return body.toString("utf8");
  if (typeof body === "string") return body;
  return null;
}

webhookRouter.post("/vapi", async (req: Request, res: Response) => {
  const raw = rawBodyOf(req);

  // Bez raw body nelze podpis ověřit. pokud tělo přišlo jako objekt, bereme
  // ho jen tehdy, když je zapnuté tokenové ověření (HMAC by neměl čím projít).
  const verification = verifyWebhook(
    raw ?? (typeof req.body === "object" && req.body ? JSON.stringify(req.body) : ""),
    req.headers as Record<string, string | string[] | undefined>,
  );

  if (!verification.ok) {
    // Důvod se loguje bez těla a bez hlaviček – nikdy neobsahuje tajemství.
    log.warn("[vapi] webhook odmítnut", { reason: verification.reason });
    res.status(verification.status).json({
      error:
        verification.status === 503
          ? "Webhook není nakonfigurovaný."
          : "Neplatné ověření webhooku.",
    });
    return;
  }

  let payload: unknown;
  try {
    payload = raw ? JSON.parse(raw) : req.body;
  } catch {
    res.status(400).json({ error: "Neplatný JSON." });
    return;
  }

  const message = (payload as { message?: unknown } | null)?.message;
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    res.status(400).json({ error: "Chybí objekt message." });
    return;
  }

  // Pre-call autorizace: odpověď je samotná funkční hodnota zprávy a
  // Vapi na ni má jen 7,5 s. Musí jít před ingestem (který by typ
  // ignoroval) a vrátit přesně tvar {assistantId} nebo {error}.
  if ((message as { type?: unknown }).type === "assistant-request") {
    const decision = await authorizeAssistantRequest(message);
    log.info("[vapi] assistant-request rozhodnutí", {
      authorized: decision.authorized,
      reason: decision.reason,
      callExternalId: decision.callExternalId ?? null,
    });
    res.status(200).json(decision.responseBody);
    return;
  }

  try {
    // Potvrzení posíláme až po zápisu, aby „200“ znamenalo „máme to“.
    const outcome = await ingestVapiMessage(message as VapiMessage);

    if (outcome.status === "failed") {
      // Zařadíme opakování; payload je už očištěný o presigned URL.
      await enqueue(
        "vapi.ingest_webhook",
        { message: scrubPayload(message as VapiMessage) },
        { maxAttempts: 5, runAt: new Date(Date.now() + 30_000) },
      ).catch((error) => {
        log.error("[vapi] nepodařilo se zařadit opakování", {
          error: error instanceof Error ? error.message : "neznámá chyba",
        });
      });
    }

    res.status(200).json({ ok: true, status: outcome.status });
  } catch (error) {
    // Zápis evidence selhal (např. databáze) – požádáme o doručení znovu.
    log.error("[vapi] webhook nezpracován", {
      error: error instanceof Error ? error.message.slice(0, 200) : "neznámá chyba",
    });
    res.status(500).json({ error: "Zpracování se nepodařilo." });
  }
});
