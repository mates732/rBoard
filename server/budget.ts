/**
 * Rozpočtová logika rBoardu.
 *
 * Zásady:
 *  - Rozpočet je měsíční částka na klientovi. 0 = bez limitu.
 *  - Každá usage událost se zapisuje jako jeden řádek a rozdělí se na část
 *    krytou rozpočtem a část nad rozpočtem. Díky tomu zůstává deduplikace
 *    přes external_id a historie je dohledatelná.
 *  - Souběžné události se serializují zámkem na řádku klienta (FOR UPDATE),
 *    takže dvě paralelní volání nemohou obě projít, když zbývá už jen jedno.
 *  - Období počítá PostgreSQL v Europe/Prague. Nový měsíc = nové období,
 *    takže reset rozpočtu je automatický. Při změně období se obnoví asistenti,
 *    které rozpočet pozastavil.
 *  - Post-budget sazby jsou v tabulce budget_rates, nikdy v kódu.
 */
import { one, withTenant, type QueryFn, type TenantContext } from "./db";
import { num } from "./metrics";
import { requestRemotePause, requestRemoteResume } from "./assistant-sync";
import { postBudgetRateFor, snapshotClientRates, type RateService } from "./budget-config";
import { fromCents, multiplyCents, roundQuantity, toCents, unitsWithinCents } from "./money";

export type BudgetAction =
  | "allowed"
  | "over_budget_blocked"
  | "duplicate"
  | "client_missing"
  | "invalid_assistant";

export type BudgetOutcome = {
  action: BudgetAction;
  eventId?: string;
  budgetAmount: number;
  postBudgetAmount: number;
  remainingCzk: number;
  usedCzk: number;
  budgetCzk: number;
  postBudgetEnabled: boolean;
  paused: boolean;
  /** Asistenti, u kterých ještě nebylo potvrzené pozastavení u Vapi. */
  remotePending?: string[];
};

export type BudgetProfile = {
  budgetCzk: number;
  unlimited: boolean;
  usedCzk: number;
  remainingCzk: number;
  postBudgetCzk: number;
  postBudgetEnabled: boolean;
  percent: number;
  period: string;
  /** Kolik by klient zaplatil nad rozpočet podle sazebníku. */
  postBudgetPriceCzk: number;
};

const currentPeriodSql = `to_char(now() AT TIME ZONE 'Europe/Prague', 'YYYY-MM')`;


/**
 * Sazba nad rozpočet pro klienta. Bere se z jeho vlastních sazeb, jinak
 * z globálního výchozího sazebníku – nikdy z konstanty v kódu.
 */
async function postBudgetRate(q: QueryFn, clientId: string, service: string): Promise<number> {
  return postBudgetRateFor(q, clientId, service);
}

/** Aktuální období podle fakturačního pásma. */
export async function currentPeriod(q: QueryFn): Promise<string> {
  const row = await one<{ period: string }>(q, `SELECT ${currentPeriodSql} AS period`);
  return row?.period ?? new Date().toISOString().slice(0, 7);
}

/**
 * Obnova po přechodu do nového období.
 * Asistenty, které pozastavil rozpočet, znovu zapne – jen ty, nic ručního.
 * Vrací počet obnovených asistentů.
 */
export async function rolloverPeriod(q: QueryFn, clientId: string, audit?: (changes: unknown) => Promise<void>) {
  const period = await currentPeriod(q);
  const client = await one<{ budget_period: string | null; post_budget_enabled: boolean }>(
    q,
    `SELECT budget_period, post_budget_enabled FROM clients WHERE id = $1`,
    [clientId],
  );
  if (!client) return { period, resumed: 0, changed: false };
  if (client.budget_period === period) return { period, resumed: 0, changed: false };

  const resumed = await q<{ id: string }>(
    `UPDATE assistants
        SET status = 'active', budget_paused = false, budget_paused_at = NULL
      WHERE client_id = $1 AND budget_paused = true
      RETURNING id`,
    [clientId],
  );
  await q(`UPDATE clients SET budget_period = $2 WHERE id = $1`, [clientId, period]);
  if (resumed.length) {
    await requestRemoteResume(q, clientId);
    if (audit) await audit({ period, resumed_assistant_ids: resumed.map((r) => r.id) });
  }
  return { period, resumed: resumed.length, changed: true };
}

/**
 * Pozastaví asistenty klienta kvůli rozpočtu (idempotentní) a naplánuje
 * skutečné doručení do Vapi. Databázový stav sám o sobě nic neprokazuje –
 * vzdálené potvrzení řeší assistant-sync.ts.
 */
async function pauseForBudget(q: QueryFn, clientId: string) {
  const paused = await q<{ id: string }>(
    `UPDATE assistants
        SET status = 'paused', budget_paused = true, budget_paused_at = now()
      WHERE client_id = $1 AND status = 'active' AND budget_paused = false
      RETURNING id`,
    [clientId],
  );
  const remote = await requestRemotePause(q, clientId);
  return { paused: paused.map((r) => r.id), remote };
}

/**
 * Pozastaví konkrétní asistenty (nebo všechny klienta při `null`) kvůli
 * komerčnímu limitu. Používá stejný `budget_paused` stav a stejné
 * vzdálené doručení do Vapi jako rozpočtové pozastavení – asistenti
 * pozastavení obnoví až explicitní reaktivací po kontrole limitů.
 */
export async function pauseAssistantsForLimit(
  q: QueryFn,
  clientId: string,
  assistantIds: string[] | null,
): Promise<{ paused: string[]; remote: string[] }> {
  const paused = await q<{ id: string }>(
    `UPDATE assistants
        SET status = 'paused', budget_paused = true, budget_paused_at = now()
      WHERE client_id = $1 AND status = 'active' AND budget_paused = false
        AND ($2::uuid[] IS NULL OR id = ANY($2::uuid[]))
      RETURNING id`,
    [clientId, assistantIds],
  );
  const remote = await requestRemotePause(q, clientId);
  return { paused: paused.map((r) => r.id), remote };
}

/** Obnoví pozastavené asistenty a naplánuje obnovení u poskytovatele. */
export async function resumeAssistantsForLimit(
  q: QueryFn,
  clientId: string,
  assistantIds: string[] | null,
): Promise<{ resumed: string[]; remote: string[] }> {
  const resumed = await q<{ id: string }>(
    `UPDATE assistants
        SET status = 'active', budget_paused = false, budget_paused_at = NULL
      WHERE client_id = $1 AND budget_paused = true
        AND ($2::uuid[] IS NULL OR id = ANY($2::uuid[]))
      RETURNING id`,
    [clientId, assistantIds],
  );
  const remote = resumed.length ? await requestRemoteResume(q, clientId) : [];
  return { resumed: resumed.map((r) => r.id), remote };
}

/** Souhrn rozpočtu pro jedno období (bez zámku, jen čtení). */
export async function budgetProfile(q: QueryFn, clientId: string): Promise<BudgetProfile | null> {
  const client = await one<{ monthly_budget_czk: string; post_budget_enabled: boolean }>(
    q,
    `SELECT monthly_budget_czk, post_budget_enabled FROM clients WHERE id = $1`,
    [clientId],
  );
  if (!client) return null;

  const period = await currentPeriod(q);
  const usage = await one<{ budget: string; post: string }>(
    q,
    `SELECT coalesce(sum(budget_amount_czk),0) AS budget, coalesce(sum(post_budget_amount_czk),0) AS post
       FROM usage_events WHERE client_id = $1 AND budget_period = $2`,
    [clientId, period],
  );

  const budgetCzk = num(client.monthly_budget_czk);
  const usedCents = toCents(usage?.budget);
  const usedCzk = fromCents(usedCents);
  const postBudgetCzk = fromCents(toCents(usage?.post));
  const unlimited = budgetCzk <= 0;

  return {
    budgetCzk,
    unlimited,
    usedCzk,
    remainingCzk: unlimited ? 0 : fromCents(Math.max(0, toCents(budgetCzk) - usedCents)),
    postBudgetCzk,
    postBudgetEnabled: Boolean(client.post_budget_enabled),
    percent: unlimited || budgetCzk <= 0 ? 0 : Math.round((usedCzk / budgetCzk) * 1000) / 10,
    period,
    postBudgetPriceCzk: postBudgetCzk,
  };
}

/** Cena nad rozpočet podle sazebníku pro danou službu a množství. */
export async function postBudgetPrice(q: QueryFn, clientId: string, service: string, quantity: number) {
  const rate = await postBudgetRate(q, clientId, service);
  return fromCents(multiplyCents(quantity, rate));
}

/**
 * Založí rozpočtovou konfiguraci klientovi, který právě vznikl.
 * Musí běžet ve stejné transakci jako INSERT klienta – buď vznikne celý
 * klient i se sazbami, nebo nic (žádný klient s poloviční konfigurací).
 */
export async function applyClientBudgetSetup(
  q: QueryFn,
  clientId: string,
  setup: { monthlyBudgetCzk: number; postBudgetEnabled: boolean; rates?: Partial<Record<RateService, number>> },
): Promise<void> {
  await q(
    `UPDATE clients SET monthly_budget_czk = $2, post_budget_enabled = $3 WHERE id = $1`,
    [clientId, setup.monthlyBudgetCzk, setup.postBudgetEnabled],
  );
  await snapshotClientRates(q, clientId, setup.rates ?? {});
}

/** Přepíše sazby jednoho klienta; ostatní služby si drží svoje hodnoty. */
export async function setClientRates(
  q: QueryFn,
  clientId: string,
  rates: Partial<Record<RateService, number>>,
): Promise<void> {
  for (const [service, rate] of Object.entries(rates)) {
    if (typeof rate !== "number") continue;
    await q(
      `INSERT INTO client_budget_rates (client_id, service, rate_czk, source)
       VALUES ($1, $2, $3, 'override')
       ON CONFLICT (client_id, service)
       DO UPDATE SET rate_czk = EXCLUDED.rate_czk, source = 'override', updated_at = now()`,
      [clientId, service, rate],
    );
  }
}

export type UsageInput = {
  clientId: string;
  assistantId?: string | null;
  service: "vapi" | "sms" | "whatsapp" | "email" | "other";
  eventType: string;
  quantity: number;
  unit: string;
  occurredAt: string;
  externalId: string;
  unitPriceCzk: number;
  costCzk: number;
  dataOrigin?: "production" | "mock";
  metadata?: Record<string, unknown>;
  /** Cenový engine (migrace 031): vazba na tarif/dohodu a snapshot pravidel. */
  tariffId?: string | null;
  agreementId?: string | null;
  providerCostCzk?: number | null;
  pricingSnapshot?: Record<string, unknown> | null;
  /**
   * Cena pochází z komerčního rozhodnutí nad aktivní dohodou (vč. included = 0).
   * Rozpočtový engine ji pak nesmí přebít legacy sazbou (jinak se included
   * minuty účtují dvakrát); rozpočtový strop a pauza při vyčerpání dál platí.
   * Bez dohody zůstává legacy chování beze změny.
   */
  commercialPriced?: boolean;
};

/**
 * Zapíše zúčtovatelnou událost se souhlasem rozpočtu.
 *
 * Rozhodnutí:
 *  - post-budget OFF a rozpočet vyčerpán → událost se NEzapíše, asistenti se
 *    pozastaví. Volající dostane 402 a nesmí pokračovat.
 *  - post-budget OFF a událost přeteče → do rozpočtu se započte jen zbytek,
 *    přebytek se neúčtuje (nebyl povolen). Metadata to zaznamenají.
 *  - post-budget ON → přebytek se účtuje sazbou z budget_rates a jde zvlášť.
 *  - Duplicitní external_id → action "duplicate", nic se nezapíše.
 *
 * Zámek na řádku klienta drží celou transakci, takže souběžná volání
 * nemohou rozpočet přeskočit.
 */
export async function recordBillableUsage(
  ctx: TenantContext,
  input: UsageInput,
): Promise<BudgetOutcome> {
  return withTenant(ctx, async (q) => {
    const client = await one<{
      id: string;
      monthly_budget_czk: string;
      post_budget_enabled: boolean;
      budget_period: string | null;
    }>(
      q,
      `SELECT id, monthly_budget_czk, post_budget_enabled, budget_period
         FROM clients WHERE id = $1 FOR UPDATE`,
      [input.clientId],
    );

    if (!client) {
      return {
        action: "client_missing",
        budgetAmount: 0,
        postBudgetAmount: 0,
        remainingCzk: 0,
        usedCzk: 0,
        budgetCzk: 0,
        postBudgetEnabled: false,
        paused: false,
      };
    }

    const period = await currentPeriod(q);
    /** Asistenti, u kterých se má doručit obnovení do Vapi (rollover). */
    let remotePending: string[] = [];

    // Nové období → obnovit asistenty pozastavené rozpočtem.
    if (client.budget_period !== period) {
      const resumed = await q<{ id: string }>(
        `UPDATE assistants SET status = 'active', budget_paused = false, budget_paused_at = NULL
          WHERE client_id = $1 AND budget_paused = true
          RETURNING id`,
        [input.clientId],
      );
      await q(`UPDATE clients SET budget_period = $2 WHERE id = $1`, [input.clientId, period]);
      // Obnovení musí dojít i k Vapi – jinak by asistent zůstal odpojený
      // od čísla navždy, protože databáze už ho vidí jako aktivního.
      if (resumed.length) {
        remotePending = await requestRemoteResume(q, input.clientId);
      }
    }

    // Asistent musí patřit stejnému klientovi. Cizí ID by zapsalo spotřebu
    // jednoho klienta k asistentovi druhého a rozbilo by to historii.
    if (input.assistantId) {
      const owner = await one<{ client_id: string }>(
        q,
        `SELECT client_id FROM assistants WHERE id = $1`,
        [input.assistantId],
      );
      if (!owner || owner.client_id !== input.clientId) {
        return {
          action: "invalid_assistant",
          budgetAmount: 0,
          postBudgetAmount: 0,
          remainingCzk: 0,
          usedCzk: 0,
          budgetCzk: num(client.monthly_budget_czk),
          postBudgetEnabled: Boolean(client.post_budget_enabled),
          paused: false,
        };
      }
    }

    // Duplicitu řeší unikátní index; kontrolujeme předem, ať neměníme rozpočet.
    const existing = await one(q, `SELECT id FROM usage_events WHERE external_id = $1`, [input.externalId]);
    if (existing) {
      const used = await one<{ total: string }>(
        q,
        `SELECT coalesce(sum(budget_amount_czk),0) AS total FROM usage_events
          WHERE client_id = $1 AND budget_period = $2`,
        [input.clientId, period],
      );
      const budgetCzk = num(client.monthly_budget_czk);
      const usedCents = toCents(used?.total);
      const usedCzk = fromCents(usedCents);
      return {
        action: "duplicate",
        eventId: String(existing.id),
        budgetAmount: 0,
        postBudgetAmount: 0,
        remainingCzk: budgetCzk <= 0 ? 0 : fromCents(Math.max(0, toCents(budgetCzk) - usedCents)),
        usedCzk,
        budgetCzk,
        postBudgetEnabled: Boolean(client.post_budget_enabled),
        paused: false,
      };
    }

    const budgetCzk = num(client.monthly_budget_czk);
    const budgetCents = toCents(budgetCzk);
    const postEnabled = Boolean(client.post_budget_enabled);
    const usedRow = await one<{ total: string }>(
      q,
      `SELECT coalesce(sum(budget_amount_czk),0) AS total FROM usage_events
        WHERE client_id = $1 AND budget_period = $2`,
      [input.clientId, period],
    );
    const usedCents = toCents(usedRow?.total);
    const usedCzk = fromCents(usedCents);

    // Bez limitu = vše je běžná spotřeba, nic se neblokuje.
    if (budgetCzk <= 0) {
      const amountCents = multiplyCents(input.quantity, input.unitPriceCzk);
      const amount = fromCents(amountCents);
      const inserted = await insertEvent(q, input, {
        budgetAmount: amount,
        postBudgetAmount: 0,
        unitPrice: input.unitPriceCzk,
        metadata: { ...(input.metadata ?? {}), budget: { unlimited: true, period } },
      });
      if (!inserted) return duplicateOutcome(budgetCzk, usedCzk, postEnabled, input.clientId, q, period);
      return {
        action: "allowed",
        eventId: inserted,
        budgetAmount: amount,
        postBudgetAmount: 0,
        remainingCzk: 0,
        usedCzk: fromCents(usedCents + amountCents),
        budgetCzk,
        postBudgetEnabled: postEnabled,
        paused: false,
      };
    }

    const remainingCents = Math.max(0, budgetCents - usedCents);

    // Rozpočet vyčerpán.
    if (remainingCents <= 0) {
      if (!postEnabled) {
        const pause = await pauseForBudget(q, input.clientId);
        await q(
          `INSERT INTO audit_log (actor_user_id, actor_email, action, entity_type, entity_id, client_id, changes)
           VALUES (NULL, 'system:budget', 'budget.exhausted_blocked', 'client', $1, $1, $2)`,
          [
            input.clientId,
            JSON.stringify({ period, attempted: input.externalId, paused: pause.paused, remote_pending: pause.remote }),
          ],
        );
        return {
          action: "over_budget_blocked",
          budgetAmount: 0,
          postBudgetAmount: 0,
          remainingCzk: 0,
          usedCzk,
          budgetCzk,
          postBudgetEnabled: false,
          paused: pause.paused.length > 0,
          remotePending: pause.remote,
        };
      }
      // ON → celé nad rozpočet, sazbou ze sazebníku.
      // U dohody je cenou efektivní komerční cena (0 za included), ne legacy sazba.
      const rate = input.commercialPriced ? input.unitPriceCzk : await postBudgetRate(q, input.clientId, input.service);
      const postAmount = fromCents(multiplyCents(input.quantity, rate));
      const inserted = await insertEvent(q, input, {
        budgetAmount: 0,
        postBudgetAmount: postAmount,
        unitPrice: rate,
        metadata: { ...(input.metadata ?? {}), budget: { period, over: true, rate } },
      });
      if (!inserted) return duplicateOutcome(budgetCzk, usedCzk, postEnabled, input.clientId, q, period);
      return {
        action: "allowed",
        eventId: inserted,
        budgetAmount: 0,
        postBudgetAmount: postAmount,
        remainingCzk: 0,
        usedCzk,
        budgetCzk,
        postBudgetEnabled: true,
        paused: false,
      };
    }

    // Zbývá část rozpočtu – rozdělíme podle jednotkové ceny.
    // U dohody (commercialPriced) je jednotková cena vždy efektivní komerční
    // cena – i když je 0 za included minuty. Legacy fallback by included
    // minuty účtoval ještě jednou legacy sazbou (produkční nález fáze 4).
    // Rozpočtový strop a pauza při vyčerpání pro dohodu dál platí (fáze 1).
    const unitPrice = input.commercialPriced
      ? input.unitPriceCzk
      : input.unitPriceCzk > 0
        ? input.unitPriceCzk
        : await postBudgetRate(q, input.clientId, input.service);
    let withinQty: number;
    let budgetAmount: number;
    let postAmount = 0;
    let postQty = 0;
    let billedUnitPrice = input.unitPriceCzk;

    if (unitPrice <= 0) {
      withinQty = input.quantity;
      budgetAmount = 0;
    } else {
      // Kolik jednotek se vejde do zbývajících haléřů – celočíselně, dolů.
      const maxQtyInBudget = unitsWithinCents(remainingCents, unitPrice);
      withinQty = Math.min(input.quantity, maxQtyInBudget);
      budgetAmount = fromCents(multiplyCents(withinQty, unitPrice));
      // Nikdy nepřekročit zbytek zaokrouhlením.
      if (toCents(budgetAmount) > remainingCents) budgetAmount = fromCents(remainingCents);
      postQty = roundQuantity(input.quantity - withinQty);
      if (postQty > 0 && postEnabled) {
        const rate = input.commercialPriced ? unitPrice : await postBudgetRate(q, input.clientId, input.service);
        postAmount = fromCents(multiplyCents(postQty, rate));
        billedUnitPrice = rate;
      }
    }

    const overflow = roundQuantity(input.quantity - withinQty);
    const absorbed = overflow > 0 && !postEnabled;

    const inserted = await insertEvent(q, input, {
      budgetAmount,
      postBudgetAmount: postAmount,
      unitPrice: billedUnitPrice,
      metadata: {
        ...(input.metadata ?? {}),
        budget: {
          period,
          within_quantity: roundQuantity(withinQty),
          over_quantity: overflow,
          absorbed_czk: absorbed ? fromCents(multiplyCents(overflow, unitPrice)) : 0,
          post_enabled: postEnabled,
        },
      },
    });
    if (!inserted) return duplicateOutcome(budgetCzk, usedCzk, postEnabled, input.clientId, q, period);

    const newUsedCents = usedCents + toCents(budgetAmount);
    const newUsed = fromCents(newUsedCents);
    let paused = false;
    // Po vyčerpání rozpočtu a při OFF asistenta okamžitě pozastavíme.
    if (!postEnabled && newUsedCents >= budgetCents) {
      const pause = await pauseForBudget(q, input.clientId);
      paused = pause.paused.length > 0;
      remotePending = pause.remote;
      if (paused) {
        await q(
          `INSERT INTO audit_log (actor_user_id, actor_email, action, entity_type, entity_id, client_id, changes)
           VALUES (NULL, 'system:budget', 'budget.reached_paused', 'client', $1, $1, $2)`,
          [
            input.clientId,
            JSON.stringify({ period, used: newUsed, budget: budgetCzk, paused: pause.paused, remote_pending: pause.remote }),
          ],
        );
      }
    }

    return {
      action: "allowed",
      eventId: inserted,
      budgetAmount,
      postBudgetAmount: postAmount,
      remainingCzk: fromCents(Math.max(0, budgetCents - newUsedCents)),
      usedCzk: newUsed,
      budgetCzk,
      postBudgetEnabled: postEnabled,
      paused,
      remotePending,
    };
  });
}

async function duplicateOutcome(
  budgetCzk: number,
  usedCzk: number,
  postEnabled: boolean,
  _clientId: string,
  _q: QueryFn,
  _period: string,
): Promise<BudgetOutcome> {
  return {
    action: "duplicate",
    budgetAmount: 0,
    postBudgetAmount: 0,
    remainingCzk: budgetCzk <= 0 ? 0 : fromCents(Math.max(0, toCents(budgetCzk) - toCents(usedCzk))),
    usedCzk,
    budgetCzk,
    postBudgetEnabled: postEnabled,
    paused: false,
  };
}

async function insertEvent(
  q: QueryFn,
  input: UsageInput,
  split: { budgetAmount: number; postBudgetAmount: number; unitPrice: number; metadata: Record<string, unknown> },
): Promise<string | null> {
  const totalAmount = fromCents(toCents(split.budgetAmount) + toCents(split.postBudgetAmount));
  const rows = await q<{ id: string }>(
    `INSERT INTO usage_events (client_id, assistant_id, service, event_type, quantity, unit, occurred_at,
       external_id, unit_price_czk, cost_czk, amount_czk, budget_amount_czk, post_budget_amount_czk,
       metadata, data_origin, tariff_id, agreement_id, provider_cost_czk, pricing_snapshot)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
     ON CONFLICT (external_id) DO NOTHING
     RETURNING id`,
    [
      input.clientId,
      input.assistantId ?? null,
      input.service,
      input.eventType,
      input.quantity,
      input.unit,
      input.occurredAt,
      input.externalId,
      split.unitPrice,
      input.costCzk,
      totalAmount,
      split.budgetAmount,
      split.postBudgetAmount,
      JSON.stringify(split.metadata),
      input.dataOrigin ?? "production",
      input.tariffId ?? null,
      input.agreementId ?? null,
      input.providerCostCzk ?? null,
      input.pricingSnapshot ? JSON.stringify(input.pricingSnapshot) : null,
    ],
  );
  return rows[0]?.id ?? null;
}

/**
 * Ruční změna rozpočtu administrátorem včetně auditu.
 * Změna se projeví okamžitě; při vyčerpání a OFF asistenta pozastaví.
 */
export async function setBudget(
  ctx: TenantContext,
  clientId: string,
  patch: { monthlyBudgetCzk?: number; postBudgetEnabled?: boolean },
) {
  return withTenant(ctx, async (q) => {
    const before = await one<{ monthly_budget_czk: string; post_budget_enabled: boolean }>(
      q,
      `SELECT monthly_budget_czk, post_budget_enabled FROM clients WHERE id = $1 FOR UPDATE`,
      [clientId],
    );
    if (!before) return null;

    const nextBudget = patch.monthlyBudgetCzk ?? num(before.monthly_budget_czk);
    const nextEnabled = patch.postBudgetEnabled ?? Boolean(before.post_budget_enabled);

    await q(
      `UPDATE clients SET monthly_budget_czk = $2, post_budget_enabled = $3 WHERE id = $1`,
      [clientId, nextBudget, nextEnabled],
    );

    // Při vypnutí post-budgetu a už vyčerpaném rozpočtu hned pozastavíme.
    const period = await currentPeriod(q);
    const usedRow = await one<{ total: string }>(
      q,
      `SELECT coalesce(sum(budget_amount_czk),0) AS total FROM usage_events
        WHERE client_id = $1 AND budget_period = $2`,
      [clientId, period],
    );
    const used = fromCents(toCents(usedRow?.total));
    let paused: string[] = [];
    let remotePending: string[] = [];
    if (!nextEnabled && nextBudget > 0 && used >= nextBudget) {
      const pause = await pauseForBudget(q, clientId);
      paused = pause.paused;
      remotePending = pause.remote;
    }
    if (nextEnabled) {
      // Zapnutí post-budgetu znovu spustí asistenty pozastavené rozpočtem –
      // včetně skutečného obnovení u Vapi.
      await q(
        `UPDATE assistants SET status = 'active', budget_paused = false, budget_paused_at = NULL
          WHERE client_id = $1 AND budget_paused = true`,
        [clientId],
      );
      remotePending = await requestRemoteResume(q, clientId);
    }

    return {
      before: {
        monthlyBudgetCzk: num(before.monthly_budget_czk),
        postBudgetEnabled: Boolean(before.post_budget_enabled),
      },
      after: { monthlyBudgetCzk: nextBudget, postBudgetEnabled: nextEnabled },
      paused,
      remotePending,
      usedCzk: fromCents(toCents(used)),
      period,
    };
  });
}
