/**
 * Výchozí rozpočtové nastavení a sazby.
 *
 * Dvě úrovně, které se nesmí plést:
 *   * globální výchozí hodnoty (`app_meta:budget.defaults`, `budget_rates.is_default`)
 *     – z nich začíná každý nový klient,
 *   * hodnoty uložené u klienta (`clients.monthly_budget_czk`,
 *     `clients.post_budget_enabled`, `client_budget_rates`)
 *     – platí pro něj od okamžiku založení.
 *
 * Změna globální sazby proto nikdy nezmění cenu existujícího klienta: při
 * založení se sazby zkopírují do `client_budget_rates`. Chybějící řádek u
 * staršího klienta znamená „platí globální sazba“, takže se nic nerozbije.
 */
import { one, type QueryFn } from "./db";
import { num } from "./metrics";

export const RATE_SERVICES = ["vapi", "sms", "whatsapp", "email", "other"] as const;
export type RateService = (typeof RATE_SERVICES)[number];

export type BudgetDefaults = {
  monthlyBudgetCzk: number;
  postBudgetEnabled: boolean;
};

export type RateRow = {
  service: RateService;
  unit: string;
  rateCzk: number;
  isDefault: boolean;
  updatedAt: string | null;
};

const DEFAULTS_KEY = "budget.defaults";

const FALLBACK_DEFAULTS: BudgetDefaults = { monthlyBudgetCzk: 0, postBudgetEnabled: false };

/**
 * Načte globální výchozí rozpočet. Poškozená nebo chybějící hodnota nesmí
 * shodit zakládání klienta – vrací se konzervativní výchozí stav (bez limitu,
 * pokračování vypnuté) a volající to vidí ve `source`.
 */
export async function budgetDefaults(q: QueryFn): Promise<BudgetDefaults & { source: "database" | "fallback" }> {
  const row = await one<{ value: string }>(q, `SELECT value FROM app_meta WHERE key = $1`, [DEFAULTS_KEY]);
  if (!row) return { ...FALLBACK_DEFAULTS, source: "fallback" };
  try {
    // Hodnota je uložená ve snake_case (stejně jako sloupce), ale API ji
    // vrací v camelCase. Čteme obě varianty, aby se formát nemusel hádat.
    const parsed = JSON.parse(row.value) as Record<string, unknown>;
    const monthly = Number(parsed.monthly_budget_czk ?? parsed.monthlyBudgetCzk);
    return {
      monthlyBudgetCzk: Number.isFinite(monthly) && monthly >= 0 ? monthly : 0,
      postBudgetEnabled: Boolean(parsed.post_budget_enabled ?? parsed.postBudgetEnabled),
      source: "database",
    };
  } catch {
    return { ...FALLBACK_DEFAULTS, source: "fallback" };
  }
}

/** Uloží globální výchozí rozpočet (jen administrátor, přes RLS). */
export async function saveBudgetDefaults(q: QueryFn, defaults: BudgetDefaults): Promise<BudgetDefaults> {
  const value = JSON.stringify({
    monthly_budget_czk: defaults.monthlyBudgetCzk,
    post_budget_enabled: defaults.postBudgetEnabled,
  });
  await q(
    `INSERT INTO app_meta (key, value) VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [DEFAULTS_KEY, value],
  );
  return budgetDefaults(q);
}

/** Globální sazby (is_default = true), seřazené podle pevného pořadí služeb. */
export async function defaultRates(q: QueryFn): Promise<RateRow[]> {
  const rows = await q<{ service: string; unit: string; rate_czk: string; is_default: boolean; updated_at: string }>(
    `SELECT service, unit, rate_czk, is_default, updated_at
       FROM budget_rates WHERE is_default = true`,
  );
  return sortRates(rows.map(toRateRow));
}

function toRateRow(row: {
  service: string;
  unit: string;
  rate_czk: string;
  is_default: boolean;
  updated_at: string | null;
}): RateRow {
  return {
    service: row.service as RateService,
    unit: row.unit,
    rateCzk: num(row.rate_czk),
    isDefault: row.is_default,
    updatedAt: row.updated_at,
  };
}

function sortRates(rates: RateRow[]): RateRow[] {
  return rates.sort((a, b) => RATE_SERVICES.indexOf(a.service) - RATE_SERVICES.indexOf(b.service));
}

/**
 * Sazby platné pro klienta: jeho vlastní řádek, jinak globální výchozí sazba.
 * Vrací i `source`, aby UI mohlo ukázat „převzato“ vs. „vlastní“.
 */
/**
 * Sazby platné pro klienta: jeho vlastní řádek, jinak globální výchozí sazba.
 *
 * Dvě cesty podle kontextu, obě končí stejným výsledkem:
 *  - admin čte `budget_rates` přímo (RLS ho pustí),
 *  - klientská session volá `client_effective_rates()` (migrace 011), protože
 *    `budget_rates` je od migrace 009 jen pro administrátora a přímý dotaz
 *    by klientovi vrátil prázdno. Funkce vrací jen jeho prodejní cenu.
 *
 * `clientId` zůstává parametrem pro admin volání; klientská větev ho
 * ignoruje a bere identitu ze session – podstrčit cizí ID tedy nejde.
 */
export async function clientRates(q: QueryFn, clientId: string): Promise<(RateRow & { source: "global" | "override" })[]> {
  const effective = await clientEffectiveRates(q);
  if (effective) return effective;

  const [globals, overrides] = await Promise.all([
    defaultRates(q),
    q<{ service: string; rate_czk: string; source: string; updated_at: string }>(
      `SELECT service, rate_czk, source, updated_at FROM client_budget_rates WHERE client_id = $1`,
      [clientId],
    ),
  ]);
  const byService = new Map(overrides.map((row) => [row.service, row]));
  return globals.map((rate) => {
    const override = byService.get(rate.service);
    if (!override) return { ...rate, source: "global" as const };
    return {
      service: rate.service,
      unit: rate.unit,
      rateCzk: num(override.rate_czk),
      isDefault: false,
      updatedAt: override.updated_at,
      source: override.source === "global" ? ("global" as const) : ("override" as const),
    };
  });
}

/**
 * Zkusí sazby přes funkci pro klientskou session.
 *
 * Vrací `null`, když funkce v této DB není (starší databáze) nebo když
 * nejsme v klientském kontextu – pak volající použije admin cestu.
 * Prázdné pole je platná odpověď: klient bez sazebník nemá dostat cizí ceny.
 */
async function clientEffectiveRates(
  q: QueryFn,
): Promise<(RateRow & { source: "global" | "override" })[] | null> {
  try {
    const rows = await q<{ service: string; unit: string; rate_czk: string; source: string }>(
      `SELECT service, unit, rate_czk, source FROM client_effective_rates()`,
    );
    // Prázdno znamená „nejsme v klientském kontextu“ (admin má
    // `app_client_id()` NULL), ne „klient nemá sazby“. Klientská session
    // dostane vždy celý výchozí sazebník, takže prázdno se bezpečně vrací
    // jako null a volající použije admin cestu.
    if (!rows.length) return null;
    return rows.map((row) => ({
      service: row.service as RateService,
      unit: row.unit,
      rateCzk: num(row.rate_czk),
      isDefault: row.source === "global",
      updatedAt: null,
      source: row.source === "override" ? ("override" as const) : ("global" as const),
    }));
  } catch {
    // Funkce neexistuje (nedoběhnutá migrace) – zkusí se admin cesta.
    return null;
  }
}

/**
 * Zkopíruje sazby do klienta při založení.
 *  - `overrides` = sazby zadané administrátorem (source = 'override'),
 *  - ostatní služby dostanou snapshot globální sazby (source = 'global'),
 *    takže pozdější změna globální sazby klientovi cenu nezmění.
 */
export async function snapshotClientRates(
  q: QueryFn,
  clientId: string,
  overrides: Partial<Record<RateService, number>> = {},
): Promise<void> {
  const globals = await defaultRates(q);
  for (const rate of globals) {
    const override = overrides[rate.service];
    const isOverride = typeof override === "number" && Number.isFinite(override) && override !== rate.rateCzk;
    await q(
      `INSERT INTO client_budget_rates (client_id, service, rate_czk, source)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (client_id, service)
       DO UPDATE SET rate_czk = EXCLUDED.rate_czk, source = EXCLUDED.source, updated_at = now()`,
      [clientId, rate.service, isOverride ? override : rate.rateCzk, isOverride ? "override" : "global"],
    );
  }
}

/**
 * Sazba, kterou se počítá spotřeba nad rozpočet pro jednoho klienta.
 * Vrací `null`, pokud sazba není známá (volající pak nesmí účtovat odhad).
 */
export async function postBudgetRateFor(q: QueryFn, clientId: string, service: string): Promise<number> {
  const own = await one<{ rate_czk: string }>(
    q,
    `SELECT rate_czk FROM client_budget_rates WHERE client_id = $1 AND service = $2`,
    [clientId, service],
  );
  if (own) return num(own.rate_czk);
  const global = await one<{ rate_czk: string }>(
    q,
    `SELECT rate_czk FROM budget_rates WHERE service = $1 AND is_default = true`,
    [service],
  );
  return global ? num(global.rate_czk) : 0;
}
