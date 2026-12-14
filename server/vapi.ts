/**
 * Vapi provider – tenká vrstva nad REST API.
 *
 * Co tento modul dělá a co ne:
 *   * Skutečně volá Vapi API (PATCH /phone-number/:id) a ověřuje výsledek
 *     čtením (GET /phone-number/:id). Nic negeneruje ani nepředstírá.
 *   * Bez `VAPI_API_KEY` se žádné volání neprovede. Volající dostane
 *     `not_configured` a systém nikdy netvrdí, že asistent je pozastavený.
 *   * Vapi nemá „pause assistant“ endpoint. Podle oficiální dokumentace
 *     (docs.vapi.ai/advanced/sip – „Set the assistantId to null“) se hovory
 *     zastaví odpojením asistenta od telefonního čísla:
 *       PATCH /phone-number/:id  { "assistantId": null }   → pozastaveno
 *       PATCH /phone-number/:id  { "assistantId": "<id>" } → obnoveno
 *     Číslo se hledá přes GET /phone-number a páruje podle assistantId;
 *     administrátor může ID čísla zadat ručně (assistants.phone_number_id).
 */

export type VapiConfig = {
  apiKey: string;
  baseUrl: string;
  timeoutMs: number;
};

export function vapiConfig(): VapiConfig {
  return {
    apiKey: process.env.VAPI_API_KEY ?? "",
    baseUrl: (process.env.VAPI_API_BASE_URL ?? "https://api.vapi.ai").replace(/\/$/, ""),
    timeoutMs: Number(process.env.VAPI_TIMEOUT_MS ?? 8000),
  };
}

export const vapiConfigured = () => Boolean(process.env.VAPI_API_KEY);

export type RemoteFailureKind = "not_configured" | "not_found" | "http" | "network" | "timeout" | "invalid";

export type RemoteOutcome =
  | { ok: true; phoneNumberId: string; detail: string }
  | {
      ok: false;
      kind: RemoteFailureKind;
      message: string;
      status?: number;
      /**
       * true = požadavek mohl na straně Vapi proběhnout, i když odpověď
       * nedorazila (timeout, přerušené spojení). Stav proto zůstává nepotvrzený
       * a opakování je bezpečné: PATCH se stejným tělem je idempotentní.
       */
      uncertain?: boolean;
    };

type VapiPhoneNumber = {
  id?: string;
  assistantId?: string | null;
  number?: string;
  name?: string;
};

type VapiFailure = Extract<RemoteOutcome, { ok: false }>;

/**
 * Síťová vrstva je nahraditelná, aby šla integrace otestovat proti lokálnímu
 * stubu bez skutečných credentials. V produkci se nikdy nenastavuje.
 */
let fetchImpl: typeof fetch = (...args) => fetch(...args);

export function setVapiFetch(impl: typeof fetch | null) {
  fetchImpl = impl ?? ((...args) => fetch(...args));
}

async function callVapi<T>(
  config: VapiConfig,
  path: string,
  init: { method: "GET" | "PATCH"; body?: unknown } = { method: "GET" },
): Promise<{ ok: true; data: T } | VapiFailure> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs);
  try {
    const response = await fetchImpl(`${config.baseUrl}${path}`, {
      method: init.method,
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        ...(init.body ? { "Content-Type": "application/json" } : {}),
      },
      body: init.body ? JSON.stringify(init.body) : undefined,
      signal: controller.signal,
    });
    const text = await response.text();
    if (!response.ok) {
      return {
        ok: false,
        kind: response.status === 404 ? "not_found" : "http",
        message: `Vapi vrátil ${response.status}: ${text.slice(0, 300)}`,
        status: response.status,
      };
    }
    return { ok: true, data: (text ? JSON.parse(text) : {}) as T };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const aborted = controller.signal.aborted;
    return {
      ok: false,
      // Timeout znamená „nevím, co se stalo“ – požadavek mohl dorazit.
      kind: aborted ? "timeout" : "network",
      uncertain: true,
      message: aborted
        ? `Vapi neodpovědělo do ${config.timeoutMs} ms; stav není potvrzený.`
        : `Vapi nebylo možné kontaktovat: ${message.slice(0, 300)}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

/** Najde telefonní číslo, které obsluhuje daný asistent. */
async function findPhoneNumber(
  config: VapiConfig,
  assistantId: string,
): Promise<{ ok: true; phone: VapiPhoneNumber } | { ok: false; kind: RemoteFailureKind; message: string; uncertain?: boolean }> {
  const listed = await callVapi<VapiPhoneNumber[]>(config, "/phone-number?limit=100");
  if (!listed.ok) {
    // Sem se dostanou i HTTP chyby; rozlišujeme jen „nenalezeno“ vs. ostatní.
    return { ok: false, kind: listed.kind, message: listed.message, uncertain: listed.uncertain };
  }
  const list = Array.isArray(listed.data) ? listed.data : [];
  const match = list.find((phone) => phone.assistantId === assistantId);
  if (!match?.id) {
    return {
      ok: false,
      kind: "not_found",
      message: `Ve Vapi není žádné telefonní číslo přiřazené asistentovi ${assistantId}.`,
    };
  }
  return { ok: true, phone: match };
}

export type PauseResult = RemoteOutcome;

/**
 * Pozastaví asistenta: odpojí ho od čísla a ověří, že číslo už asistenta nemá.
 * Vrací potvrzení z API – nikdy „předpokládaný“ úspěch.
 */
export async function pauseAssistantRemote(input: {
  vapiAssistantId: string;
  phoneNumberId?: string | null;
}): Promise<PauseResult> {
  const config = vapiConfig();
  if (!config.apiKey) {
    return { ok: false, kind: "not_configured", message: "VAPI_API_KEY není nastaven – vzdálené pozastavení se neprovedlo." };
  }
  if (!input.vapiAssistantId) {
    return { ok: false, kind: "invalid", message: "Asistent nemá Vapi Assistant ID." };
  }

  let phoneNumberId = input.phoneNumberId || null;
  if (!phoneNumberId) {
    const found = await findPhoneNumber(config, input.vapiAssistantId);
    if (!found.ok) return { ok: false, kind: found.kind, message: found.message, uncertain: found.uncertain };
    phoneNumberId = found.phone.id!;
  }

  // Pojistka: ručně zadané ID čísla se musí ověřit, že opravdu patří tomuto
  // asistentovi. Jinak by překlep odpojil cizího asistenta.
  const current = await callVapi<VapiPhoneNumber>(config, `/phone-number/${phoneNumberId}`);
  if (!current.ok) {
    return {
      ok: false,
      kind: current.kind,
      message: `Telefonní číslo ${phoneNumberId} se nepodařilo ověřit: ${current.message}`,
      status: current.status,
      uncertain: current.uncertain,
    };
  }
  const owner = current.data?.assistantId ?? null;
  if (owner && owner !== input.vapiAssistantId) {
    return {
      ok: false,
      kind: "invalid",
      message: `Číslo ${phoneNumberId} obsluhuje jiného asistenta (${owner}), ne ${input.vapiAssistantId}.`,
    };
  }
  if (!owner) {
    // Už je odpojené – není co dělat, ale stav je potvrzeně pozastavený.
    return {
      ok: true,
      phoneNumberId,
      detail: `Číslo ${phoneNumberId} už asistenta nemá; stav je potvrzený.`,
    };
  }

  const patched = await callVapi<VapiPhoneNumber>(config, `/phone-number/${phoneNumberId}`, {
    method: "PATCH",
    body: { assistantId: null },
  });
  if (!patched.ok) {
    return {
      ok: false,
      kind: patched.kind,
      message: patched.message,
      status: patched.status,
      uncertain: patched.uncertain,
    };
  }

  // Ověření odpovědí i následným čtením – potvrzuje se skutečný stav čísla.
  const stillAttached = patched.data?.assistantId;
  if (stillAttached) {
    return {
      ok: false,
      kind: "invalid",
      message: `Vapi po PATCH stále vrací assistantId=${stillAttached}.`,
    };
  }
  const reread = await callVapi<VapiPhoneNumber>(config, `/phone-number/${phoneNumberId}`);
  if (!reread.ok) {
    return {
      ok: false,
      kind: reread.kind,
      message: `Pozastavení se nepodařilo ověřit čtením: ${reread.message}`,
      status: reread.status,
      uncertain: reread.uncertain,
    };
  }
  if (reread.data?.assistantId) {
    return {
      ok: false,
      kind: "invalid",
      message: `Po PATCH číslo stále obsluhuje asistenta ${reread.data.assistantId}.`,
    };
  }
  return {
    ok: true,
    phoneNumberId,
    detail: `Asistent odpojen od čísla ${patched.data?.number ?? phoneNumberId}.`,
  };
}

/** Znovu přiřadí asistenta k číslu (obnovení po novém období). */
export async function resumeAssistantRemote(input: {
  vapiAssistantId: string;
  phoneNumberId: string;
}): Promise<RemoteOutcome> {
  const config = vapiConfig();
  if (!config.apiKey) {
    return { ok: false, kind: "not_configured", message: "VAPI_API_KEY není nastaven – obnovení se neprovedlo." };
  }
  const patched = await callVapi<VapiPhoneNumber>(config, `/phone-number/${input.phoneNumberId}`, {
    method: "PATCH",
    body: { assistantId: input.vapiAssistantId },
  });
  if (!patched.ok) {
    return {
      ok: false,
      kind: patched.kind,
      message: patched.message,
      status: patched.status,
      uncertain: patched.uncertain,
    };
  }
  if (patched.data?.assistantId !== input.vapiAssistantId) {
    return {
      ok: false,
      kind: "invalid",
      message: `Vapi po PATCH nevrací očekávané assistantId (${patched.data?.assistantId ?? "null"}).`,
    };
  }
  // Ověření čtením: potvrzuje se skutečný stav čísla, ne jen odpověď na PATCH.
  const verified = await callVapi<VapiPhoneNumber>(config, `/phone-number/${input.phoneNumberId}`);
  if (!verified.ok) {
    return {
      ok: false,
      kind: verified.kind,
      message: `Obnovení se nepodařilo ověřit čtením: ${verified.message}`,
      status: verified.status,
      uncertain: verified.uncertain,
    };
  }
  if (verified.data?.assistantId !== input.vapiAssistantId) {
    return {
      ok: false,
      kind: "invalid",
      message: `Po obnovení číslo stále neobsluhuje asistenta ${input.vapiAssistantId}.`,
    };
  }
  return {
    ok: true,
    phoneNumberId: input.phoneNumberId,
    detail: `Asistent znovu přiřazen k číslu ${patched.data?.number ?? input.phoneNumberId}.`,
  };
}

/**
 * Ukončení běžícího hovoru přes live call control (podle oficiální
 * dokumentace docs.vapi.ai/calls/call-features):
 *   GET /call/:id                → ověření stavu, asistenta a controlUrl
 *   POST {controlUrl} {"type":"end-call"}
 *
 * Pojistky: bez API klíče se nic neděje; hovor musí patřit očekávanému
 * asistentovi a být `in-progress`. controlUrl se nikdy neskládá ručně –
 * bere se z odpovědi Vapi (`monitor.controlUrl`). Úspěch znamená
 * „příkaz přijat“ (200 {status:"ok"}), ne potvrzené ukončení hovoru.
 */
export type StopCallOutcome =
  | { ok: true; detail: string; callStatus: string }
  | {
      ok: false;
      kind: "not_configured" | "not_found" | "not_active" | "assistant_mismatch" | "http" | "network" | "timeout" | "invalid";
      message: string;
      status?: number;
    };

type VapiCallRecord = {
  id?: string;
  status?: string;
  assistantId?: string;
  monitor?: { controlUrl?: string };
};

async function fetchJson(
  url: string,
  init: { method: "GET" | "POST"; body?: unknown; headers?: Record<string, string> },
  timeoutMs: number,
): Promise<{ ok: true; status: number; data: Record<string, unknown> } | { ok: false; kind: "http" | "network" | "timeout" | "invalid"; message: string; status?: number }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: init.method,
      headers: { ...(init.body ? { "Content-Type": "application/json" } : {}), ...(init.headers ?? {}) },
      body: init.body ? JSON.stringify(init.body) : undefined,
      signal: controller.signal,
    });
    const text = await response.text();
    if (!response.ok) {
      return { ok: false, kind: "http", message: `Vapi vrátil ${response.status}: ${text.slice(0, 300)}`, status: response.status };
    }
    try {
      return { ok: true, status: response.status, data: (text ? JSON.parse(text) : {}) as Record<string, unknown> };
    } catch {
      return { ok: false, kind: "invalid", message: "Vapi vrátilo neplatný JSON." };
    }
  } catch (error) {
    const aborted = controller.signal.aborted;
    return {
      ok: false,
      kind: aborted ? "timeout" : "network",
      message: aborted ? `Vapi neodpovědělo do ${timeoutMs} ms.` : `Vapi nebylo možné kontaktovat: ${String((error as Error)?.message ?? error).slice(0, 300)}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function stopActiveCall(input: {
  callExternalId: string;
  expectedAssistantExternalId?: string | null;
}): Promise<StopCallOutcome> {
  const config = vapiConfig();
  if (!config.apiKey) {
    return { ok: false, kind: "not_configured", message: "VAPI_API_KEY není nastaven – ukončení hovoru se neprovedlo." };
  }
  if (!input.callExternalId) {
    return { ok: false, kind: "invalid", message: "Chybí ID hovoru." };
  }
  const fetched = await fetchJson(
    `${config.baseUrl}/call/${encodeURIComponent(input.callExternalId)}`,
    { method: "GET", headers: { Authorization: `Bearer ${config.apiKey}` } },
    config.timeoutMs,
  );
  if (!fetched.ok) {
    if (fetched.status === 404) return { ok: false, kind: "not_found", message: fetched.message, status: 404 };
    return { ok: false, kind: fetched.kind, message: fetched.message, status: fetched.status };
  }
  const call = fetched.data as VapiCallRecord;
  if (input.expectedAssistantExternalId && call.assistantId !== input.expectedAssistantExternalId) {
    return {
      ok: false,
      kind: "assistant_mismatch",
      message: `Hovor obsluhuje jiný asistent (${call.assistantId ?? "neznámý"}) – ukončení odmítnuto.`,
    };
  }
  if (call.status !== "in-progress") {
    return { ok: false, kind: "not_active", message: `Hovor není aktivní (status: ${call.status ?? "neznámý"}) – ukončení odmítnuto.` };
  }
  const controlUrl = call.monitor?.controlUrl;
  if (!controlUrl) {
    return { ok: false, kind: "invalid", message: "Volání nemá controlUrl – live call control není k dispozici." };
  }
  const publicKey = process.env.VAPI_PUBLIC_API_KEY ?? "";
  // Selhání směrování příkazu může u Vapi trvat ~30 s (oficiální docs),
  // proto delší timeout než u běžných volání.
  const control = await fetchJson(
    controlUrl,
    {
      method: "POST",
      body: { type: "end-call" },
      headers: publicKey ? { Authorization: `Bearer ${publicKey}` } : {},
    },
    Math.max(config.timeoutMs, 35_000),
  );
  if (!control.ok) {
    return { ok: false, kind: control.kind, message: control.message, status: control.status };
  }
  return { ok: true, detail: "Vapi přijalo příkaz end-call pro běžící hovor.", callStatus: String(call.status) };
}
