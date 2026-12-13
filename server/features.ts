/**
 * Centrální správa funkcí a oprávnění klientů.
 *
 * Jediné místo, kde se rozhoduje, jestli klient na funkci má nárok a jestli
 * je vůbec použitelná. Backend se ptá u každého chráněného endpointu – skrytá
 * položka v menu není zabezpečení.
 *
 * ---------------------------------------------------------------------------
 * Tři stavy, které se záměrně neslévají do jednoho booleanu
 * ---------------------------------------------------------------------------
 *   enabled      Administrátor funkci povolil. Uloženo v `client_features`.
 *   configured   Potřebná integrace je skutečně nastavená. Odvozeno z dat,
 *                nikdy ne z toho, že je přepínač zapnutý.
 *   operational  implemented && configured. Teprve tato funkce se smí klientovi
 *                ukázat jako dostupná a smí se použít.
 *
 * Příklad: admin zapne SMS, ale klient nemá SMS bránu.
 *   enabled = true, configured = false, operational = false → klient ji nevidí.
 *
 * ---------------------------------------------------------------------------
 * Data
 * ---------------------------------------------------------------------------
 *   `premium_features` – registr funkcí (kategorie, implemented, integrace),
 *   `client_features`  – zapnutí pro konkrétního klienta.
 *
 * Klient bez vlastního řádku dostane `default_enabled` (dnes všude `false`).
 * Vypnutí nic nemaže: historie zůstává a po opětovném zapnutí je okamžitě
 * vidět.
 *
 * Stav se počítá v SQL, ne v TypeScriptu. Kdyby se pravidla „co je
 * configured“ rozepsala na čtyřech místech (session, admin GET, admin PATCH,
 * gate), dřív nebo později by se rozešla.
 */
import { one, type QueryFn } from "./db";

/**
 * Klíče funkcí, na které se kód odkazuje.
 *
 * Registr v databázi může obsahovat i další funkce; tady jsou jen ty, které
 * některý endpoint skutečně kontroluje. Přidání další kontroly = další
 * konstanta a jedno místo, kde se na ni ptá.
 */
export const FEATURES = {
  activityCenter: "activity_center",
  sms: "sms",
  whatsapp: "whatsapp",
  outboundCalls: "outbound_calls",
  callTranscripts: "call_transcripts",
  callRecordings: "call_recordings",
  advancedAnalytics: "advanced_analytics",
  smsFollowups: "sms_followups",
  whatsappFollowups: "whatsapp_followups",
  appointmentBooking: "appointment_booking",
  scheduledCalls: "scheduled_calls",
  crmHandoffs: "crm_handoffs",
  /** Vyhrazeno skutečnému externímu CRM. Fáze 2D ho nepoužívá. */
  crmIntegration: "crm_integration",
} as const;

export type FeatureKey = (typeof FEATURES)[keyof typeof FEATURES];

/** Stav jedné funkce pro jednoho klienta. */
export type FeatureState = {
  key: string;
  name: string;
  description: string;
  category: "channels" | "premium" | "automation";
  /** Existuje kód, který funkci umí? U nedodělaných integrací `false`. */
  implemented: boolean;
  integration: string | null;
  /**
   * Funkce je hotová jen pro simulaci. Nikdy není `operational`, ani když je
   * zapnutá a nakonfigurovaná – v produkci by neměla co dělat.
   */
  simulation_only: boolean;
  enabled: boolean;
  configured: boolean;
  /**
   * Existuje v kódu živý adaptér integrace? `configured` je pravda o datech
   * (klient má produkční bránu), `adapter_ready` pravda o kódu. Teprve obojí
   * dohromady smí funkci pustit do provozu.
   */
  adapter_ready: boolean;
  /** enabled && implemented && configured && adapter_ready. Co smí klient vidět. */
  operational: boolean;
  /**
   * Demo klient v neprodukčním prostředí může funkci zkoušet v simulaci.
   * Není to `configured` ani `operational` – je to samostatný, jasně označený
   * režim. V produkci je vždy `false`.
   */
  simulation: boolean;
  /** Proč funkce není operational – krátká věta pro administraci. */
  detail: string | null;
  updated_at: string | null;
  updated_by_name: string | null;
};

/**
 * Odvození stavu v SQL.
 *
 * `configured` se ptá na skutečná data:
 *   internal   – zdroj dat je sám rBoard (tabulka hovorů), tedy vždy hotovo;
 *                prázdný seznam je legitimní stav, ne chybějící konfigurace,
 *   vapi       – musí být aktivní asistent s vyplněným externím ID,
 *   sms        – musí být aktivní *produkční* služba druhu sms,
 *   whatsapp   – totéž pro whatsapp,
 *   none       – konfiguraci zatím nelze ověřit, tedy `false`.
 *
 * `demo` služby se záměrně nepočítají: ukázková data nesmí vydávat funkci
 * za připravenou.
 */
/**
 * Integrace, pro které existuje živý adaptér v kódu.
 *
 * Tohle je jediné místo, kde se to říká. `sms`, `whatsapp` ani `outbound`
 * živý adaptér nemají – umí jen simulátor. Produkční řádek v
 * `client_services` je tedy pravda o datech, ale funkce se nesmí hlásit jako
 * provozuschopná, dokud adaptér v kódu není. Jinak by administrace zapnula
 * funkci, která při prvním použití spadne na „brána není nakonfigurovaná“.
 *
 * Až adaptér vznikne, doplní se sem jeho integrace a stav se sám srovná.
 */
const LIVE_ADAPTERS = new Set(["internal", "automation", "vapi"]);

export function liveAdapterAvailable(integration: string | null): boolean {
  return Boolean(integration) && LIVE_ADAPTERS.has(integration as string);
}

/** SQL ekvivalent `liveAdapterAvailable` – seznam je z jedné konstanty. */
const adapterReadySql = `(b.integration IN (${[...LIVE_ADAPTERS]
  .map((name) => `'${name}'`)
  .join(", ")}))`;

export function featureStateSql(clientRef: string): string {
  // `clientRef` je odkaz na sloupec nebo placeholder – nikdy text od uživatele.
  if (!/^(\$\d+|[a-z_][a-z0-9_.]*)$/i.test(clientRef)) {
    throw new Error(`Neplatný odkaz na klienta: ${clientRef}`);
  }
  return `
  WITH base AS (
    SELECT pf.key, pf.name, pf.description, pf.category, pf.implemented,
           pf.integration, pf.simulation_only, pf.sort_order, pf.default_enabled,
           coalesce(cf.enabled, pf.default_enabled, false) AS enabled,
           cf.updated_at,
           u.name AS updated_by_name
      FROM premium_features pf
      LEFT JOIN client_features cf
        ON cf.feature_key = pf.key AND cf.client_id = ${clientRef}
      LEFT JOIN users u ON u.id = cf.updated_by
  ), probe AS (
    SELECT
      EXISTS (
        SELECT 1 FROM assistants a
         WHERE a.client_id = ${clientRef} AND a.status = 'active'
           AND a.external_id IS NOT NULL AND a.external_id <> ''
      ) AS has_active_assistant
  )
  SELECT b.key, b.name, b.description, b.category, b.implemented, b.integration,
         b.simulation_only, b.sort_order, b.enabled,
         CASE b.integration
           WHEN 'internal' THEN true
           WHEN 'vapi' THEN p.has_active_assistant
           WHEN 'sms' THEN EXISTS (
             SELECT 1 FROM client_services s
              WHERE s.client_id = ${clientRef} AND s.kind = 'sms'
                AND s.status = 'active' AND s.data_origin = 'production'
           )
           WHEN 'whatsapp' THEN EXISTS (
             SELECT 1 FROM client_services s
              WHERE s.client_id = ${clientRef} AND s.kind = 'whatsapp'
                AND s.status = 'active' AND s.data_origin = 'production'
           )
           -- Odchozí hovory potřebují produkční hlasovou službu. Aktivní
           -- asistent nestačí: demo asistent má ukázkové external_id a
           -- simulátor by se tím vydával za provoz.
           WHEN 'outbound' THEN EXISTS (
             SELECT 1 FROM client_services s
              WHERE s.client_id = ${clientRef} AND s.kind = 'voice'
                AND s.status = 'active' AND s.data_origin = 'production'
           )
           -- Automatizace se neptá na produkční bránu kanálu, ale na svou
           -- konfiguraci. configured = existuje zapnuté workflow, tedy je co
           -- spustit. Samotné zapnutí funkce nestačí.
           WHEN 'automation' THEN EXISTS (
             SELECT 1 FROM client_automations ca
              WHERE ca.client_id = ${clientRef}
                AND ca.workflow_key = b.key
                AND ca.enabled
           )
           ELSE false
         END AS configured,
         ${adapterReadySql} AS adapter_ready,
         b.updated_at, b.updated_by_name
    FROM base b CROSS JOIN probe p
`;
}

/** Doplní odvozené stavy a české vysvětlení, proč funkce nejede. */
function toState(
  row: Omit<FeatureState, "operational" | "detail" | "simulation">,
  simulation: boolean,
): FeatureState {
  // `simulation_only` je čtvrtá, samostatná překážka: simulace nikdy nesmí
  // vydávat funkci za provozuschopnou, ani když je vše ostatní splněné.
  const operational = Boolean(
    row.enabled && row.implemented && row.configured && row.adapter_ready && !row.simulation_only,
  );
  return { ...row, operational, simulation, detail: explain(row, simulation) };
}

/**
 * Vysvětlení stavu lidskou řečí.
 *
 * Pořadí je důležité: „nedodělaná integrace“ je silnější tvrzení než
 * „chybí konfigurace“, protože ani správná konfigurace ji zatím nespustí.
 */
function explain(
  row: Omit<FeatureState, "operational" | "detail" | "simulation">,
  simulation: boolean,
): string | null {
  // `operational` tu schválně není: vysvětluje se jen stav, kdy funkce nejede,
  // a `toState` ho dopočítá stejnými pravidly jako dotaz.
  if (row.enabled && row.implemented && row.configured && row.adapter_ready && !row.simulation_only) {
    return null;
  }
  if (row.enabled && row.implemented && row.configured && !row.adapter_ready) {
    // Data jsou v pořádku, chybí ale kód, který by je použil. Neslibovat
    // „chybí nastavení“, to by operátora poslalo hledat neexistující problém.
    return "Integrace je připravená v datech, ale rBoard zatím nemá živý adaptér. Zapne se po jeho dokončení.";
  }
  if (!row.enabled) {
    return row.implemented
      ? "Vypnuto – klient k funkci nemá přístup."
      : "Vypnuto – funkce zatím není v rBoardu implementovaná.";
  }
  if (!row.implemented) {
    return "Připraveno k budoucímu doprogramování – kód pro tuto funkci zatím neexistuje, proto ji nelze zapnout do provozu.";
  }
  if (!row.configured) {
    if (row.simulation_only) {
      // Administrátor má dostat radu, co udělat, ne jen že to nejde.
      return "Zapnuto, ale chybí nastavení workflow – prodleva, šablona a kanál. Zatím běží jen v simulaci.";
    }
    if (simulation) {
      return "Demo klient – v tomto prostředí je dostupná v simulačním režimu. Data jsou označená jako „Simulováno“ a v produkci se funkce nezobrazí.";
    }
    switch (row.integration) {
      case "sms":
        return "Zapnuto, ale klient nemá aktivní produkční SMS bránu – klient ji zatím neuvidí.";
      case "whatsapp":
        return "Zapnuto, ale klient nemá aktivní produkční WhatsApp integraci – klient ji zatím neuvidí.";
      case "outbound":
        return "Zapnuto, ale klient nemá aktivní produkční hlasovou službu – odchozí hovory zatím nepoběží.";
      case "vapi":
        return "Zapnuto, ale klient nemá aktivního asistenta s napojením na Vapi.";
      case "automation":
        return "Zapnuto, ale chybí nastavení workflow – není prodleva, šablona ani kanál.";
      case "internal":
        // Interní zdroj je vždy k dispozici; sem se to nedostane.
        return "Zapnuto, ale zdroj dat není k dispozici.";
      default:
        return "Zapnuto, ale konfiguraci této funkce zatím nelze ověřit.";
    }
  }
  if (row.simulation_only) {
    // Zapnuto a nakonfigurováno, ale kód umí jen simulaci.
    return simulation
      ? "Běží jen v simulaci. Data jsou označená jako „Simulováno“ a do provozu se funkce nezapne, dokud nevznikne skutečná integrace."
      : "Hotovo jen pro simulaci – do provozu se tato funkce zatím nezapíná.";
  }
  return null;
}

/** Jsme v produkci? Simulace se v produkci nikdy nezapíná. */
export function isProduction(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_ENV === "production";
}

/**
 * Smí se funkce v tomto prostředí vůbec zkusit v simulaci?
 *
 * Do Fáze 2C byla tahle podmínka napsaná čtyřikrát (SMS, WhatsApp, odchozí
 * hovory, seznam funkcí) a v SQL ještě jednou. Pátá kopie by vznikla pro
 * automatizace, takže je teď na jednom místě.
 *
 * Pravidla zůstávají úzká:
 *   * nejsme v produkci,
 *   * klient je demo (`clients.data_origin = 'mock'`),
 *   * funkce je zapnutá a implementovaná.
 *
 * Kanály navíc vyžadují, aby chyběla produkční konfigurace – jinak má
 * přednost živý režim. Automatizace produkční bránu nemá, takže se na
 * `configured` neptá: i nedokončená konfigurace je vidět jako „chybí
 * nastavení“, ne jako nedostupná funkce.
 *
 * Simulace nikdy neznamená `configured = true`; je to jiná cesta, ne jiný stav.
 */
export type SimulationRow = {
  integration: string | null;
  implemented: boolean;
  enabled: boolean;
  configured: boolean;
  simulation_only?: boolean;
};

/** Integrace, které mají živý režim a simulují jen při chybějící bráně. */
const LIVE_INTEGRATIONS = new Set(["sms", "whatsapp", "outbound", "vapi"]);

export function simulationEligible(
  row: SimulationRow,
  clientOrigin: string | null,
  production: boolean = isProduction(),
): boolean {
  if (production || clientOrigin !== "mock") return false;
  if (!row.enabled || !row.implemented) return false;
  if (row.integration === "automation") return true;
  return LIVE_INTEGRATIONS.has(row.integration ?? "") && !row.configured;
}

/**
 * Společný dotaz pro všechny `…SimulationAllowed` funkce.
 *
 * Bere jen `clientId` ze session, nikdy z těla požadavku. Neznámý klíč =
 * `false` (fail closed).
 */
async function featureSimulationAllowed(
  q: QueryFn,
  clientId: string,
  key: FeatureKey,
): Promise<boolean> {
  if (isProduction()) return false;
  const row = await one<SimulationRow & { origin: string | null }>(
    q,
    `WITH state AS (${featureStateSql("$1")})
     SELECT s.enabled, s.implemented, s.configured, s.integration, s.simulation_only,
            (SELECT data_origin FROM clients WHERE id = $1) AS origin
       FROM state s WHERE s.key = $2`,
    [clientId, key],
  );
  return Boolean(row && simulationEligible(row, row.origin));
}

/** Může klient dostat SMS v simulačním režimu? */
export function smsSimulationAllowed(q: QueryFn, clientId: string): Promise<boolean> {
  return featureSimulationAllowed(q, clientId, FEATURES.sms);
}

/** Režim SMS pro klienta: živý, simulační, nebo žádný. */
export async function smsAccess(
  q: QueryFn,
  clientId: string,
): Promise<"live" | "simulation" | null> {
  if (await featureEnabled(q, clientId, FEATURES.sms)) return "live";
  if (await smsSimulationAllowed(q, clientId)) return "simulation";
  return null;
}

/** Může klient dostat WhatsApp v simulačním režimu? */
export function whatsappSimulationAllowed(q: QueryFn, clientId: string): Promise<boolean> {
  return featureSimulationAllowed(q, clientId, FEATURES.whatsapp);
}

/** Režim WhatsApp pro klienta: živý, simulační, nebo žádný. */
export async function whatsappAccess(
  q: QueryFn,
  clientId: string,
): Promise<"live" | "simulation" | null> {
  if (await featureEnabled(q, clientId, FEATURES.whatsapp)) return "live";
  if (await whatsappSimulationAllowed(q, clientId)) return "simulation";
  return null;
}

/** Může klient dostat odchozí hovory v simulačním režimu? */
export function outboundCallsSimulationAllowed(
  q: QueryFn,
  clientId: string,
): Promise<boolean> {
  return featureSimulationAllowed(q, clientId, FEATURES.outboundCalls);
}

/** Režim odchozích hovorů: živý, simulační, nebo žádný. */
export async function outboundCallsAccess(
  q: QueryFn,
  clientId: string,
): Promise<"live" | "simulation" | null> {
  if (await featureEnabled(q, clientId, FEATURES.outboundCalls)) return "live";
  if (await outboundCallsSimulationAllowed(q, clientId)) return "simulation";
  return null;
}

/**
 * Režim jednoho automation workflow.
 *
 * V 2D je `live` nedosažitelné: `featureEnabled` vrací `operational`, a to je
 * u `simulation_only` funkcí vždy `false`. Až vznikne skutečná integrace,
 * stačí změnit jeden příznak – volající kód se nemění.
 */
export async function automationAccess(
  q: QueryFn,
  clientId: string,
  key: FeatureKey,
): Promise<"live" | "simulation" | null> {
  if (await featureEnabled(q, clientId, key)) return "live";
  if (await featureSimulationAllowed(q, clientId, key)) return "simulation";
  return null;
}

/**
 * Je funkce pro klienta *použitelná*?
 *
 * Ptá se na `operational`, ne na `enabled` – zapnutý přepínač bez konfigurace
 * nesmí pustit data ani API. Bere jen `clientId` ze session, nikdy z těla
 * požadavku. Neznámá funkce = `false` (fail closed).
 */
export async function featureEnabled(
  q: QueryFn,
  clientId: string,
  key: FeatureKey,
): Promise<boolean> {
  const row = await one<{ operational: boolean }>(
    q,
    `WITH state AS (${featureStateSql("$1")})
     SELECT (enabled AND implemented AND configured AND adapter_ready AND NOT simulation_only) AS operational
       FROM state WHERE key = $2`,
    [clientId, key],
  );
  return Boolean(row?.operational);
}

/** Zapne nebo vypne funkci. Volá se výhradně z admin endpointu. */
export async function setFeatureEnabled(
  q: QueryFn,
  clientId: string,
  key: string,
  enabled: boolean,
  actorUserId: string,
): Promise<void> {
  await q(
    `INSERT INTO client_features (client_id, feature_key, enabled, updated_by, updated_at)
     VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (client_id, feature_key)
     DO UPDATE SET enabled = EXCLUDED.enabled,
                   updated_by = EXCLUDED.updated_by,
                   updated_at = now()`,
    [clientId, key, enabled, actorUserId],
  );
}

/** Existuje klíč v registru? Chrání admin API před vymyšlenými funkcemi. */
export async function featureExists(q: QueryFn, key: string): Promise<boolean> {
  const row = await one(q, `SELECT key FROM premium_features WHERE key = $1`, [key]);
  return Boolean(row);
}

/** Stavy všech funkcí pro klienta – pro administraci. */
export async function featureStates(q: QueryFn, clientId: string): Promise<FeatureState[]> {
  const rows = await q<Omit<FeatureState, "operational" | "detail" | "simulation">>(
    `WITH state AS (${featureStateSql("$1")})
     SELECT key, name, description, category, implemented, integration,
            simulation_only, enabled, configured, adapter_ready, updated_at, updated_by_name
       FROM state
      ORDER BY sort_order, key`,
    [clientId],
  );
  const [client] = await q<{ data_origin: string }>(
    `SELECT data_origin FROM clients WHERE id = $1`,
    [clientId],
  );
  // Stejná pravidla jako `smsSimulationAllowed` a spol. – jeden predikát,
  // ne pátá kopie. Když se rozejdou, rozejde se i menu s gatem na API.
  const origin = client?.data_origin ?? null;
  const production = isProduction();
  return rows.map((row) => toState(row, simulationEligible(row, origin, production)));
}
