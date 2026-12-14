/**
 * Admin API cenového enginu (`/api/admin/pricing/*`) + klientský komerční
 * pohled (`/api/portal/commercial`).
 *
 * Bezpečnost:
 *   * admin router je celý za `requireAdmin` – komponenty, profily, FX,
 *     tarify, dohody, scénáře, náklady poskytovatele a úpravy jsou
 *     interní finanční data.
 *   * portálový endpoint běží za `requireClient`, bere klienta výhradně
 *     ze session a vrací jen komerční DTO (tarif, poplatky, spotřeba) –
 *     nikdy náklady, marže ani konfiguraci poskytovatele.
 *   * každá mutace píše auditní záznam; verze entit se snaží service vrstva.
 */

import { Router } from "express";
import { z } from "zod";
import { one, withTenant, type QueryFn } from "../db";
import { requireAdmin, requireClient, type SessionUser } from "../auth";
import { budgetProfile, pauseAssistantsForLimit, resumeAssistantsForLimit } from "../budget";
import { randomUUID } from "node:crypto";
import { fromCents, toCents } from "../money";
import { dec, decToNumber, decToString, fromCents as decFromCents } from "../pricing/decimal";
import {
  breakEvenUnits,
  calculateProfile,
  calculateTariffRevenue,
  costPlusPriceCents,
  marginPercentFromPrice,
  markupPercentFromPrice,
  targetMarginPriceCents,
  type CalcComponent,
  type CalcLineInput,
} from "../pricing/calculate";
import {
  componentDto,
  convertAmountToCzkCents,
  createAgreementTx,
  createComponent,
  createProviderProfile,
  createTariff,
  duplicateComponent,
  estimateAssistantVariableCost,
  fxRowsForDate,
  getAssistantProfile,
  getComponent,
  getTariffWithLines,
  listComponents,
  listProviderProfiles,
  latestFxRate,
  resolveActiveAgreement,
  saveAssistantProfile,
  setProviderProfileComponents,
  tariffLinesForAgreement,
  updateComponent,
  updateTariff,
} from "../pricing/service";
import {
  CUSTOMER_SCOPE_ASSISTANT,
  addClientCredit,
  assessCommercial,
  deductClientCredit,
  dimensionUsage,
  evaluateCommercialState,
  ledgerKeyExists,
  upsertLimitState,
  withCommercialLock,
  writeLedger,
} from "../pricing/commercial";
import {
  cycleStartBefore,
  firstBillingDate,
  isoDateOnly,
  pragueToday,
  retrySubscription,
  rollForwardNextBillingDate,
  runSubscriptionNow,
} from "../pricing/billing";
import { stopActiveCall, vapiConfigured } from "../vapi";

const adminCtx = (user: SessionUser) => ({ userId: user.id, role: "admin" as const, clientId: null });

async function audit(
  q: QueryFn,
  user: SessionUser,
  action: string,
  entityType: string,
  entityId: string | null,
  clientId: string | null,
  changes: Record<string, unknown>,
) {
  await q(
    `INSERT INTO audit_log (actor_user_id, actor_email, action, entity_type, entity_id, client_id, changes)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [user.id, user.email, action, entityType, entityId, clientId, JSON.stringify(changes)],
  );
}

const moneyInput = z.union([z.number().nonnegative(), z.string().regex(/^\d+(\.\d+)?$/)]);

export const pricingAdminRouter = Router();
pricingAdminRouter.use(requireAdmin);

/* ------------------------------------------------------------------ */
/* Komponenty                                                          */
/* ------------------------------------------------------------------ */

const componentSchema = z.object({
  code: z.string().trim().min(1).max(80),
  name: z.string().trim().min(1).max(200),
  provider: z.string().trim().max(120).optional(),
  category: z.string().trim().max(120).optional(),
  description: z.string().max(2000).optional(),
  currency: z.enum(["CZK", "USD", "EUR"]).optional(),
  pricingUnit: z.string().trim().min(1).max(60),
  unitCost: moneyInput.optional(),
  fixedCost: moneyInput.optional(),
  fixedInterval: z.enum(["month", "year", "day", "one_time", "none"]).optional(),
  minCharge: moneyInput.optional(),
  minMonthlyCommitment: moneyInput.optional(),
  externalRef: z.string().trim().max(200).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  status: z.enum(["active", "inactive", "archived"]).optional(),
  effectiveFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

pricingAdminRouter.get("/components", async (req, res) => {
  const user = req.user!;
  const data = await withTenant(adminCtx(user), async (q) => {
    const rows = await listComponents(q, {
      status: typeof req.query.status === "string" && req.query.status !== "all" ? req.query.status : undefined,
      query: typeof req.query.q === "string" && req.query.q ? req.query.q : undefined,
    });
    return rows.map(componentDto);
  });
  res.json({ components: data });
});

pricingAdminRouter.post("/components", async (req, res) => {
  const parsed = componentSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Neplatná komponenta.", detail: parsed.error.issues[0]?.message });
  const user = req.user!;
  try {
    const created = await withTenant(adminCtx(user), async (q) => {
      const row = await createComponent(q, user.id, parsed.data);
      await audit(q, user, "pricing.component_created", "cost_component", row.id, null, { code: row.code });
      return row;
    });
    res.status(201).json({ component: componentDto(created) });
  } catch (error) {
    res.status(409).json({ error: "Komponentu se nepodařilo vytvořit (pravděpodobně duplicitní kód).", detail: String(error).slice(0, 200) });
  }
});

pricingAdminRouter.patch("/components/:id", async (req, res) => {
  const parsed = componentSchema.partial().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Neplatná úprava komponenty." });
  const user = req.user!;
  const updated = await withTenant(adminCtx(user), async (q) => {
    const row = await updateComponent(q, user.id, req.params.id, parsed.data);
    if (row) await audit(q, user, "pricing.component_updated", "cost_component", row.id, null, { version: row.version });
    return row;
  });
  if (!updated) return res.status(404).json({ error: "Komponenta nenalezena." });
  res.json({ component: componentDto(updated) });
});

pricingAdminRouter.post("/components/:id/duplicate", async (req, res) => {
  const user = req.user!;
  const copy = await withTenant(adminCtx(user), async (q) => {
    const row = await duplicateComponent(q, user.id, req.params.id);
    if (row) await audit(q, user, "pricing.component_duplicated", "cost_component", row.id, null, { from: req.params.id });
    return row;
  });
  if (!copy) return res.status(404).json({ error: "Komponenta nenalezena." });
  res.status(201).json({ component: componentDto(copy) });
});

pricingAdminRouter.post("/components/:id/archive", async (req, res) => {
  const user = req.user!;
  const updated = await withTenant(adminCtx(user), async (q) => {
    const row = await updateComponent(q, user.id, req.params.id, { status: "archived" });
    if (row) await audit(q, user, "pricing.component_archived", "cost_component", row.id, null, {});
    return row;
  });
  if (!updated) return res.status(404).json({ error: "Komponenta nenalezena." });
  res.json({ component: componentDto(updated) });
});

/* ------------------------------------------------------------------ */
/* FX kurzy                                                            */
/* ------------------------------------------------------------------ */

pricingAdminRouter.get("/fx-rates", async (req, res) => {
  const user = req.user!;
  const data = await withTenant(adminCtx(user), async (q) => {
    const rows = await q<Record<string, unknown>>(
      `SELECT id, base_currency, quote_currency, rate, source, effective_from, note, created_at
         FROM fx_rates ORDER BY base_currency, quote_currency, effective_from DESC LIMIT 200`,
    );
    return rows.map((r) => ({ ...r, rate: Number(r.rate) }));
  });
  res.json({ rates: data });
});

const fxSchema = z.object({
  baseCurrency: z.enum(["CZK", "USD", "EUR"]),
  quoteCurrency: z.enum(["CZK", "USD", "EUR"]),
  rate: z.union([z.number().positive(), z.string().regex(/^\d+(\.\d+)?$/)]),
  source: z.string().trim().max(80).optional(),
  effectiveFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  note: z.string().max(500).optional(),
});

pricingAdminRouter.post("/fx-rates", async (req, res) => {
  const parsed = fxSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Neplatný kurz." });
  if (parsed.data.baseCurrency === parsed.data.quoteCurrency) {
    return res.status(400).json({ error: "Základní a cílová měna musí být různé." });
  }
  const user = req.user!;
  try {
    const row = await withTenant(adminCtx(user), async (q) => {
      const rows = await q<Record<string, unknown>>(
        `INSERT INTO fx_rates (base_currency, quote_currency, rate, source, effective_from, note, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, base_currency, quote_currency, rate, source, effective_from, note`,
        [
          parsed.data.baseCurrency,
          parsed.data.quoteCurrency,
          String(parsed.data.rate),
          parsed.data.source ?? "manual",
          parsed.data.effectiveFrom,
          parsed.data.note ?? "",
          user.id,
        ],
      );
      await audit(q, user, "pricing.fx_created", "fx_rate", String(rows[0].id), null, {
        pair: `${parsed.data.baseCurrency}/${parsed.data.quoteCurrency}`,
        rate: String(parsed.data.rate),
      });
      return rows[0];
    });
    res.status(201).json({ rate: { ...row, rate: Number(row.rate) } });
  } catch {
    res.status(409).json({ error: "Kurz pro toto datum už existuje." });
  }
});

/* ------------------------------------------------------------------ */
/* Provider profily                                                    */
/* ------------------------------------------------------------------ */

pricingAdminRouter.get("/provider-profiles", async (req, res) => {
  const user = req.user!;
  const data = await withTenant(adminCtx(user), (q) => listProviderProfiles(q));
  res.json({ profiles: data });
});

pricingAdminRouter.post("/provider-profiles", async (req, res) => {
  const parsed = z
    .object({
      provider: z.string().trim().min(1).max(120),
      name: z.string().trim().min(1).max(200),
      description: z.string().max(2000).optional(),
      currency: z.enum(["CZK", "USD", "EUR"]).optional(),
      componentIds: z.array(z.string().uuid()).optional(),
    })
    .safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Neplatný provider profil." });
  const user = req.user!;
  try {
    const created = await withTenant(adminCtx(user), async (q) => {
      const profile = await createProviderProfile(q, user.id, parsed.data);
      if (parsed.data.componentIds) {
        await setProviderProfileComponents(q, String(profile.id), parsed.data.componentIds);
      }
      await audit(q, user, "pricing.provider_profile_created", "provider_profile", String(profile.id), null, {
        provider: parsed.data.provider,
      });
      return profile;
    });
    res.status(201).json({ profile: created });
  } catch {
    res.status(409).json({ error: "Profil pro tohoto poskytovatele už existuje." });
  }
});

pricingAdminRouter.put("/provider-profiles/:id/components", async (req, res) => {
  const parsed = z.object({ componentIds: z.array(z.string().uuid()) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Neplatný seznam komponent." });
  const user = req.user!;
  await withTenant(adminCtx(user), async (q) => {
    await setProviderProfileComponents(q, req.params.id, parsed.data.componentIds);
    await audit(q, user, "pricing.provider_profile_components", "provider_profile", req.params.id, null, {
      count: parsed.data.componentIds.length,
    });
  });
  res.json({ ok: true });
});

/* ------------------------------------------------------------------ */
/* Nákladové profily asistentů                                          */
/* ------------------------------------------------------------------ */

pricingAdminRouter.get("/assistant-profiles", async (req, res) => {
  const user = req.user!;
  const data = await withTenant(adminCtx(user), async (q) => {
    const rows = await q<Record<string, unknown>>(
      `SELECT p.id, p.assistant_id, a.name AS assistant_name, c.company_name AS client_name,
              p.allocation_method, p.status, p.version,
              (SELECT count(*)::int FROM assistant_cost_profile_lines l WHERE l.profile_id = p.id AND l.enabled) AS line_count
         FROM assistant_cost_profiles p
         JOIN assistants a ON a.id = p.assistant_id
         JOIN clients c ON c.id = a.client_id
        ORDER BY c.company_name, a.name`,
    );
    return rows;
  });
  res.json({ profiles: data });
});

pricingAdminRouter.get("/assistant-profiles/:assistantId", async (req, res) => {
  const user = req.user!;
  const data = await withTenant(adminCtx(user), (q) => getAssistantProfile(q, req.params.assistantId));
  if (!data) return res.status(404).json({ error: "Asistent nemá nákladový profil." });
  res.json({ profile: data.profile, lines: data.lines });
});

const assistantProfileSchema = z.object({
  allocationMethod: z
    .enum(["none", "equal_per_customer", "equal_per_assistant", "per_minute", "per_event", "percentage", "revenue_weighted", "manual"])
    .optional(),
  allocationPercent: moneyInput.nullable().optional(),
  status: z.enum(["draft", "active", "archived"]).optional(),
  lines: z
    .array(
      z.object({
        componentId: z.string().uuid(),
        enabled: z.boolean().optional(),
        conditionDimension: z.string().trim().max(80).optional(),
        quantityAssumption: moneyInput.nullable().optional(),
        notes: z.string().max(500).optional(),
      }),
    )
    .min(1),
});

pricingAdminRouter.put("/assistant-profiles/:assistantId", async (req, res) => {
  const parsed = assistantProfileSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Neplatný nákladový profil.", detail: parsed.error.issues[0]?.message });
  const user = req.user!;
  try {
    const saved = await withTenant(adminCtx(user), async (q) => {
      const result = await saveAssistantProfile(q, user.id, req.params.assistantId, parsed.data);
      await audit(q, user, "pricing.assistant_profile_saved", "assistant_cost_profile", result?.profile.id ?? null, null, {
        assistantId: req.params.assistantId,
        version: result?.profile.version,
      });
      return result;
    });
    res.json({ profile: saved?.profile, lines: saved?.lines ?? [] });
  } catch (error) {
    res.status(400).json({ error: "Profil se nepodařilo uložit.", detail: String(error).slice(0, 200) });
  }
});

/* ------------------------------------------------------------------ */
/* Kalkulačka a scénáře                                                */
/* ------------------------------------------------------------------ */

const calculatorLineSchema = z.object({
  componentId: z.string().uuid(),
  quantity: moneyInput,
  enabled: z.boolean().optional(),
  conditionDimension: z.string().trim().max(80).optional(),
});

const tariffCalcSchema = z
  .object({
    monthlyFeeCzk: moneyInput.optional(),
    lines: z
      .array(
        z.object({
          dimension: z.string().trim().min(1).max(80),
          includedQuantity: moneyInput.optional(),
          unitPriceCzk: moneyInput.optional(),
          usedQuantity: moneyInput.optional(),
        }),
      )
      .optional(),
    assistantsCount: z.number().int().nonnegative().optional(),
    includedAssistants: z.number().int().nonnegative().optional(),
    extraAssistantFeeCzk: moneyInput.optional(),
    discountPercent: moneyInput.optional(),
  })
  .optional();

const strategySchema = z
  .object({
    markupPercent: moneyInput.optional(),
    targetMarginPercent: moneyInput.optional(),
    manualPriceCzk: moneyInput.optional(),
  })
  .optional();

function strategyResult(
  totalCostCents: number,
  strategy: { markupPercent?: number | string; targetMarginPercent?: number | string; manualPriceCzk?: number | string } | undefined,
) {
  const result: Record<string, unknown> = {
    costPlusPriceCents: null as number | null,
    targetMarginPriceCents: null as number | null,
    chosenPriceCents: null as number | null,
    chosenMarginPercent: null as number | null,
    chosenMarkupPercent: null as number | null,
    breakEvenPriceCents: totalCostCents,
  };
  if (strategy?.markupPercent !== undefined) {
    result.costPlusPriceCents = costPlusPriceCents(totalCostCents, strategy.markupPercent);
  }
  if (strategy?.targetMarginPercent !== undefined) {
    result.targetMarginPriceCents = targetMarginPriceCents(totalCostCents, strategy.targetMarginPercent);
  }
  const chosen =
    strategy?.manualPriceCzk !== undefined
      ? Math.round(Number(strategy.manualPriceCzk) * 100)
      : strategy?.targetMarginPercent !== undefined
        ? targetMarginPriceCents(totalCostCents, strategy.targetMarginPercent)
        : strategy?.markupPercent !== undefined
          ? costPlusPriceCents(totalCostCents, strategy.markupPercent)
          : null;
  result.chosenPriceCents = chosen;
  if (chosen !== null) {
    result.chosenMarginPercent = marginPercentFromPrice(chosen, totalCostCents);
    result.chosenMarkupPercent = markupPercentFromPrice(chosen, totalCostCents);
  }
  return result;
}

async function calculateFromLines(
  q: QueryFn,
  lines: { componentId: string; quantity: number | string; enabled?: boolean; conditionDimension?: string }[],
  extra: {
    conditions?: Record<string, boolean>;
    allocation?: Parameters<typeof calculateProfile>[0]["allocation"];
    tariff?: z.infer<typeof tariffCalcSchema>;
    strategy?: z.infer<typeof strategySchema>;
  },
) {
  const onDate = new Date().toISOString().slice(0, 10);
  const fx = await fxRowsForDate(q, onDate);
  const calcLines: CalcLineInput[] = [];
  for (const line of lines) {
    const row = await getComponent(q, line.componentId);
    if (!row) throw new Error(`Komponenta ${line.componentId} nenalezena.`);
    const component: CalcComponent = {
      id: row.id,
      code: row.code,
      name: row.name,
      currency: row.currency,
      pricingUnit: row.pricing_unit,
      unitCost: String(row.unit_cost),
      fixedCost: String(row.fixed_cost),
      fixedInterval: row.fixed_interval,
      minCharge: String(row.min_charge),
      minMonthlyCommitment: String(row.min_monthly_commitment),
    };
    calcLines.push({ component, quantity: line.quantity, enabled: line.enabled, conditionDimension: line.conditionDimension });
  }
  const profile = calculateProfile({ lines: calcLines, fx, conditions: extra.conditions, allocation: extra.allocation });
  const tariff = extra.tariff
    ? calculateTariffRevenue({
        monthlyFeeCzk: extra.tariff.monthlyFeeCzk ?? 0,
        lines: (extra.tariff.lines ?? []).map((l) => ({
          dimension: l.dimension,
          includedQuantity: l.includedQuantity ?? 0,
          unitPriceCzk: l.unitPriceCzk ?? 0,
          usedQuantity: l.usedQuantity ?? 0,
        })),
        assistantsCount: extra.tariff.assistantsCount ?? 1,
        includedAssistants: extra.tariff.includedAssistants ?? 1,
        extraAssistantFeeCzk: extra.tariff.extraAssistantFeeCzk ?? 0,
        discountPercent: extra.tariff.discountPercent,
      })
    : null;
  const revenueCents = tariff?.totalCzkCents ?? null;
  const strategy = strategyResult(profile.totalMonthlyCzkCents, extra.strategy);
  const grossCents = revenueCents === null ? null : revenueCents - profile.totalMonthlyCzkCents;
  return {
    profile,
    tariff,
    revenueCents,
    grossCents,
    grossMarginPercent: revenueCents !== null && revenueCents > 0 && grossCents !== null
      ? marginPercentFromPrice(revenueCents, profile.totalMonthlyCzkCents)
      : null,
    breakEvenUnits: tariff && tariff.lines.length > 0
      ? breakEvenUnits({
          fixedMonthlyCzkCents: profile.fixedMonthlyCzkCents + profile.allocatedCzkCents,
          unitPriceCzkCents: Math.round(Number(tariff.lines[0].unitPriceCzk) * 100),
          unitVariableCostCzkCents: profile.lines.length > 0
            ? Math.round(profile.variableCzkCents / Math.max(1, Number(profile.lines[0].quantity) || 1))
            : 0,
        })
      : null,
    strategy,
    fxUsed: fx,
  };
}

pricingAdminRouter.post("/calculator", async (req, res) => {
  const parsed = z
    .object({
      lines: z.array(calculatorLineSchema).min(1),
      conditions: z.record(z.string(), z.boolean()).optional(),
      allocation: z
        .object({
          method: z.string().max(40),
          sharedPoolCzk: moneyInput.optional(),
          percent: moneyInput.nullable().optional(),
          ownQuantity: moneyInput.optional(),
          totalQuantity: moneyInput.optional(),
        })
        .optional(),
      tariff: tariffCalcSchema,
      strategy: strategySchema,
    })
    .safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Neplatný vstup kalkulačky." });
  const user = req.user!;
  try {
    const result = await withTenant(adminCtx(user), (q) =>
      calculateFromLines(q, parsed.data.lines, {
        conditions: parsed.data.conditions,
        allocation: parsed.data.allocation,
        tariff: parsed.data.tariff,
        strategy: parsed.data.strategy,
      }),
    );
    res.json({ result });
  } catch (error) {
    res.status(400).json({ error: String(error).slice(0, 300) });
  }
});

pricingAdminRouter.post("/calculator/profile", async (req, res) => {
  const parsed = z
    .object({
      assistantId: z.string().uuid(),
      quantityOverridesByUnit: z.record(z.string(), moneyInput).optional(),
      allocation: z
        .object({
          method: z.string().max(40),
          sharedPoolCzk: moneyInput.optional(),
          percent: moneyInput.nullable().optional(),
          ownQuantity: moneyInput.optional(),
          totalQuantity: moneyInput.optional(),
        })
        .optional(),
      tariff: tariffCalcSchema,
      strategy: strategySchema,
    })
    .safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Neplatný vstup kalkulačky." });
  const user = req.user!;
  try {
    const result = await withTenant(adminCtx(user), async (q) => {
      const resolved = await getAssistantProfile(q, parsed.data.assistantId);
      if (!resolved) throw new Error("Asistent nemá nákladový profil.");
      const lines = resolved.lines.map((l) => ({
        componentId: String(l.component_id),
        quantity:
          parsed.data.quantityOverridesByUnit?.[String(l.pricing_unit)] ??
          (l.quantity_assumption === null || l.quantity_assumption === undefined ? 0 : String(l.quantity_assumption)),
        enabled: l.enabled === true,
        conditionDimension: String(l.condition_dimension ?? ""),
      }));
      return calculateFromLines(q, lines, {
        allocation: parsed.data.allocation,
        tariff: parsed.data.tariff,
        strategy: parsed.data.strategy,
      });
    });
    res.json({ result });
  } catch (error) {
    res.status(400).json({ error: String(error).slice(0, 300) });
  }
});

pricingAdminRouter.get("/scenarios", async (req, res) => {
  const user = req.user!;
  const data = await withTenant(adminCtx(user), async (q) => {
    const rows = await q<Record<string, unknown>>(
      `SELECT id, name, inputs, created_at, updated_at FROM pricing_scenarios ORDER BY updated_at DESC`,
    );
    return rows;
  });
  res.json({ scenarios: data });
});

const scenarioSchema = z.object({
  name: z.string().trim().min(1).max(200),
  inputs: z.record(z.string(), z.unknown()),
});

pricingAdminRouter.post("/scenarios", async (req, res) => {
  const parsed = scenarioSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Neplatný scénář." });
  const user = req.user!;
  const row = await withTenant(adminCtx(user), async (q) => {
    const rows = await q<Record<string, unknown>>(
      `INSERT INTO pricing_scenarios (name, inputs, created_by) VALUES ($1,$2,$3) RETURNING id, name, inputs`,
      [parsed.data.name, JSON.stringify(parsed.data.inputs), user.id],
    );
    await audit(q, user, "pricing.scenario_created", "pricing_scenario", String(rows[0].id), null, { name: parsed.data.name });
    return rows[0];
  });
  res.status(201).json({ scenario: row });
});

pricingAdminRouter.patch("/scenarios/:id", async (req, res) => {
  const parsed = scenarioSchema.partial().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Neplatný scénář." });
  const user = req.user!;
  const row = await withTenant(adminCtx(user), async (q) => {
    const rows = await q<Record<string, unknown>>(
      `UPDATE pricing_scenarios SET name = COALESCE($2,name), inputs = COALESCE($3,inputs), updated_at = now()
        WHERE id = $1 RETURNING id, name, inputs`,
      [req.params.id, parsed.data.name ?? null, parsed.data.inputs ? JSON.stringify(parsed.data.inputs) : null],
    );
    return rows[0] ?? null;
  });
  if (!row) return res.status(404).json({ error: "Scénář nenalezen." });
  res.json({ scenario: row });
});

pricingAdminRouter.delete("/scenarios/:id", async (req, res) => {
  const user = req.user!;
  await withTenant(adminCtx(user), async (q) => {
    await q(`DELETE FROM pricing_scenarios WHERE id = $1`, [req.params.id]);
    await audit(q, user, "pricing.scenario_deleted", "pricing_scenario", req.params.id, null, {});
  });
  res.json({ ok: true });
});

/* ------------------------------------------------------------------ */
/* Tarify                                                              */
/* ------------------------------------------------------------------ */

const tariffLineSchema = z.object({
  dimension: z.string().trim().min(1).max(80),
  unit: z.string().trim().min(1).max(60),
  includedQuantity: moneyInput.optional(),
  overageUnitPrice: moneyInput.optional(),
  currency: z.enum(["CZK", "USD", "EUR"]).nullable().optional(),
  overageEnabled: z.boolean().nullable().optional(),
  hardLimitQuantity: moneyInput.nullable().optional(),
});

const tariffSchema = z.object({
  code: z.string().trim().min(1).max(80),
  name: z.string().trim().min(1).max(200),
  description: z.string().max(2000).optional(),
  commercialModel: z.enum(["subscription", "prepaid", "payg", "enterprise", "custom"]).optional(),
  currency: z.enum(["CZK", "USD", "EUR"]).optional(),
  status: z.enum(["draft", "active", "archived"]).optional(),
  monthlyFee: moneyInput.optional(),
  setupFee: moneyInput.optional(),
  includedAssistants: z.number().int().nonnegative().optional(),
  extraAssistantFee: moneyInput.optional(),
  billingFrequency: z.string().trim().max(40).optional(),
  minDurationMonths: z.number().int().nonnegative().optional(),
  validFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  validTo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  overageEnabled: z.boolean().optional(),
  hardLimitEnabled: z.boolean().optional(),
  spendingLimitCzk: moneyInput.nullable().optional(),
  lines: z.array(tariffLineSchema).optional(),
});

pricingAdminRouter.get("/tariffs", async (req, res) => {
  const user = req.user!;
  const data = await withTenant(adminCtx(user), async (q) => {
    const rows = await q<Record<string, unknown>>(
      `SELECT t.id, t.code, t.name, t.description, t.commercial_model, t.currency, t.status,
              t.monthly_fee, t.setup_fee, t.included_assistants, t.extra_assistant_fee,
              t.billing_frequency, t.min_duration_months, t.valid_from, t.valid_to, t.metadata, t.version,
              t.overage_enabled, t.hard_limit_enabled, t.spending_limit_czk,
              (SELECT count(*) FROM customer_agreements a WHERE a.tariff_id = t.id AND a.status = 'active') AS active_agreements
         FROM tariffs t ORDER BY t.name`,
    );
    return rows.map((r) => ({
      ...r,
      monthlyFee: Number(r.monthly_fee),
      setupFee: Number(r.setup_fee),
      extraAssistantFee: Number(r.extra_assistant_fee),
      activeAgreements: Number(r.active_agreements),
    }));
  });
  res.json({ tariffs: data });
});

pricingAdminRouter.get("/tariffs/:id", async (req, res) => {
  const user = req.user!;
  const data = await withTenant(adminCtx(user), (q) => getTariffWithLines(q, req.params.id));
  if (!data) return res.status(404).json({ error: "Tarif nenalezen." });
  res.json({ tariff: data.tariff, lines: data.lines });
});

pricingAdminRouter.post("/tariffs", async (req, res) => {
  const parsed = tariffSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Neplatný tarif.", detail: parsed.error.issues[0]?.message });
  const user = req.user!;
  try {
    const created = await withTenant(adminCtx(user), async (q) => {
      const full = await createTariff(q, user.id, parsed.data);
      await audit(q, user, "pricing.tariff_created", "tariff", String(full!.tariff.id), null, { code: parsed.data.code });
      return full;
    });
    res.status(201).json({ tariff: created!.tariff, lines: created!.lines });
  } catch {
    res.status(409).json({ error: "Tarif s tímto kódem už existuje." });
  }
});

pricingAdminRouter.patch("/tariffs/:id", async (req, res) => {
  const parsed = tariffSchema.partial().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Neplatná úprava tarifu." });
  const user = req.user!;
  const updated = await withTenant(adminCtx(user), async (q) => {
    const full = await updateTariff(q, user.id, req.params.id, parsed.data);
    if (full) {
      await audit(q, user, "pricing.tariff_updated", "tariff", String(full.tariff.id), null, {
        version: full.tariff.version,
      });
    }
    return full;
  });
  if (!updated) return res.status(404).json({ error: "Tarif nenalezen." });
  res.json({ tariff: updated.tariff, lines: updated.lines });
});

pricingAdminRouter.post("/tariffs/:id/duplicate", async (req, res) => {
  const user = req.user!;
  const created = await withTenant(adminCtx(user), async (q) => {
    const source = await getTariffWithLines(q, req.params.id);
    if (!source) return null;
    const t = source.tariff as Record<string, unknown>;
    let code = `${String(t.code)}-copy`;
    for (let attempt = 2; attempt < 50; attempt += 1) {
      const existing = await one(q, `SELECT id FROM tariffs WHERE code = $1`, [code]);
      if (!existing) break;
      code = `${String(t.code)}-copy-${attempt}`;
    }
    const full = await createTariff(q, user.id, {
      code,
      name: `${String(t.name)} (kopie)`,
      description: String(t.description ?? ""),
      commercialModel: String(t.commercial_model),
      currency: String(t.currency),
      status: "draft",
      monthlyFee: String(t.monthly_fee),
      setupFee: String(t.setup_fee),
      includedAssistants: Number(t.included_assistants),
      extraAssistantFee: String(t.extra_assistant_fee),
      billingFrequency: String(t.billing_frequency),
      minDurationMonths: Number(t.min_duration_months),
      validFrom: (t.valid_from as string) ?? null,
      validTo: (t.valid_to as string) ?? null,
      metadata: (t.metadata as Record<string, unknown>) ?? {},
      overageEnabled: t.overage_enabled === null || t.overage_enabled === undefined ? undefined : Boolean(t.overage_enabled),
      hardLimitEnabled: Boolean(t.hard_limit_enabled),
      spendingLimitCzk: (t.spending_limit_czk as string) ?? null,
      lines: source.lines.map((l) => ({
        dimension: String(l.dimension),
        unit: String(l.unit),
        includedQuantity: String(l.included_quantity),
        overageUnitPrice: String(l.overage_unit_price),
        currency: (l.currency as string) ?? null,
        overageEnabled: (l.overage_enabled as boolean | null) ?? null,
        hardLimitQuantity: (l.hard_limit_quantity as string) ?? null,
      })),
    });
    await audit(q, user, "pricing.tariff_duplicated", "tariff", String(full!.tariff.id), null, { from: req.params.id });
    return full;
  });
  if (!created) return res.status(404).json({ error: "Tarif nenalezen." });
  res.status(201).json({ tariff: created.tariff, lines: created.lines });
});

/* ------------------------------------------------------------------ */
/* Zákaznické dohody                                                    */
/* ------------------------------------------------------------------ */

pricingAdminRouter.get("/agreements", async (req, res) => {
  const user = req.user!;
  const clientId = typeof req.query.client_id === "string" && req.query.client_id ? req.query.client_id : null;
  const data = await withTenant(adminCtx(user), async (q) => {
    const rows = await q<Record<string, unknown>>(
      `SELECT a.id, a.client_id, c.company_name, a.tariff_id, t.name AS tariff_name, t.code AS tariff_code,
              a.tariff_version, a.status, a.effective_from, a.expires_at,
              a.custom_monthly_fee, a.discount_percent, a.spending_limit_czk, a.overrides, a.notes, a.version,
              a.allowance_mode, a.min_balance_czk, a.suspension_threshold_czk, a.auto_recharge_amount_czk,
              a.auto_recharge_threshold_czk, a.low_balance_threshold_czk, a.notify_customer_on_limit, a.warning_thresholds,
              a.hybrid_assistant_caps
         FROM customer_agreements a
         JOIN clients c ON c.id = a.client_id
         JOIN tariffs t ON t.id = a.tariff_id
        WHERE ($1::uuid IS NULL OR a.client_id = $1)
        ORDER BY a.created_at DESC`,
      [clientId],
    );
    return rows;
  });
  res.json({ agreements: data });
});

const agreementSchema = z.object({
  clientId: z.string().uuid(),
  tariffId: z.string().uuid(),
  effectiveFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  expiresAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  customMonthlyFee: moneyInput.nullable().optional(),
  discountPercent: moneyInput.optional(),
  spendingLimitCzk: moneyInput.nullable().optional(),
  overrides: z.record(z.string(), z.unknown()).optional(),
  notes: z.string().max(2000).optional(),
  allowanceMode: z.enum(["shared", "per_assistant", "hybrid"]).optional(),
  minBalanceCzk: moneyInput.optional(),
  suspensionThresholdCzk: moneyInput.optional(),
  autoRechargeAmountCzk: moneyInput.nullable().optional(),
  autoRechargeThresholdCzk: moneyInput.nullable().optional(),
  lowBalanceThresholdCzk: moneyInput.nullable().optional(),
  notifyCustomerOnLimit: z.boolean().optional(),
  warningThresholds: z.array(z.number().min(1).max(100)).max(10).optional(),
  hybridAssistantCaps: z
    .record(z.string(), z.record(z.string(), z.union([z.number().nonnegative().max(1_000_000_000), z.string().regex(/^\d+(\.\d+)?$/)])))
    .optional(),
});

pricingAdminRouter.post("/agreements", async (req, res) => {
  const parsed = agreementSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Neplatná dohoda." });
  const user = req.user!;
  try {
    const created = await withTenant(adminCtx(user), async (q) => {
      const agreement = await createAgreementTx(q, user, parsed.data);
      if (agreement) {
        await audit(q, user, "pricing.agreement_created", "customer_agreement", String(agreement.id), parsed.data.clientId, {
          tariffId: parsed.data.tariffId,
          tariffVersion: agreement.tariff_version,
        });
      }
      return agreement;
    });
    if (!created) return res.status(404).json({ error: "Klient nebo tarif nenalezen." });
    res.status(201).json({ agreement: created });
  } catch {
    res.status(409).json({ error: "Dohodu se nepodařilo založit." });
  }
});

/* ------------------------------------------------------------------ */
/* Finanční přehled                                                    */
/* ------------------------------------------------------------------ */

pricingAdminRouter.get("/financial-summary", async (req, res) => {
  const user = req.user!;
  const from = typeof req.query.from === "string" && /^\d{4}-\d{2}-\d{2}$/.test(req.query.from) ? req.query.from : null;
  const to = typeof req.query.to === "string" && /^\d{4}-\d{2}-\d{2}$/.test(req.query.to) ? req.query.to : null;
  const clientId = typeof req.query.client_id === "string" && req.query.client_id ? req.query.client_id : null;
  const assistantId = typeof req.query.assistant_id === "string" && req.query.assistant_id ? req.query.assistant_id : null;
  const tariffId = typeof req.query.tariff_id === "string" && req.query.tariff_id ? req.query.tariff_id : null;

  const where = `
    WHERE ($1::date IS NULL OR u.occurred_at >= $1::timestamptz)
      AND ($2::date IS NULL OR u.occurred_at < ($2::date + 1))
      AND ($3::uuid IS NULL OR u.client_id = $3)
      AND ($4::uuid IS NULL OR u.assistant_id = $4)
      AND ($5::uuid IS NULL OR u.tariff_id = $5)`;
  const params = [from, to, clientId, assistantId, tariffId];
  const costExpr = `coalesce(pcr.actual_czk, pcr.estimated_czk, u.provider_cost_czk, u.cost_czk, 0)`;

  const data = await withTenant(adminCtx(user), async (q) => {
    const totals = await one<Record<string, string>>(
      q,
      `SELECT coalesce(sum(u.amount_czk),0) AS revenue,
              coalesce(sum(${costExpr}),0) AS cost,
              coalesce(sum(coalesce(pcr.estimated_czk, u.provider_cost_czk, u.cost_czk, 0)),0) AS estimated,
              coalesce(sum(pcr.actual_czk),0) AS actual,
              count(*)::text AS events,
              count(*) FILTER (WHERE pcr.status = 'actual')::text AS actual_events,
              count(*) FILTER (WHERE pcr.id IS NULL AND coalesce(u.provider_cost_czk, u.cost_czk, 0) <= 0)::text AS uncosted_events
         FROM usage_events u
         LEFT JOIN provider_cost_records pcr ON pcr.usage_event_id = u.id ${where}`,
      params,
    );
    const byClient = await q<Record<string, unknown>>(
      `SELECT u.client_id, c.company_name,
              coalesce(sum(u.amount_czk),0) AS revenue,
              coalesce(sum(${costExpr}),0) AS cost,
              count(*)::int AS events
         FROM usage_events u
         JOIN clients c ON c.id = u.client_id
         LEFT JOIN provider_cost_records pcr ON pcr.usage_event_id = u.id ${where}
        GROUP BY u.client_id, c.company_name
        ORDER BY revenue DESC`,
      params,
    );
    const byTariff = await q<Record<string, unknown>>(
      `SELECT u.tariff_id, coalesce(t.name, 'Bez tarifu (legacy)') AS tariff_name,
              coalesce(sum(u.amount_czk),0) AS revenue,
              coalesce(sum(${costExpr}),0) AS cost,
              count(*)::int AS events
         FROM usage_events u
         LEFT JOIN tariffs t ON t.id = u.tariff_id
         LEFT JOIN provider_cost_records pcr ON pcr.usage_event_id = u.id ${where}
        GROUP BY u.tariff_id, t.name
        ORDER BY revenue DESC`,
      params,
    );
    const counts = await one<{ clients: string; assistants: string }>(
      q,
      `SELECT (SELECT count(*)::text FROM clients WHERE status = 'active') AS clients,
              (SELECT count(*)::text FROM assistants WHERE status = 'active') AS assistants`,
    );
    return { totals, byClient, byTariff, counts };
  });

  const revenueCents = toCents(data.totals!.revenue);
  const costCents = toCents(data.totals!.cost);
  const grossCents = revenueCents - costCents;
  const decorate = (rows: Record<string, unknown>[]) =>
    rows.map((r) => {
      const rev = toCents(String(r.revenue));
      const cost = toCents(String(r.cost));
      return {
        ...r,
        revenueCzk: fromCents(rev),
        costCzk: fromCents(cost),
        grossCzk: fromCents(rev - cost),
        marginPercent: rev > 0 ? marginPercentFromPrice(rev, cost) : null,
      };
    });

  res.json({
    summary: {
      revenueCzk: fromCents(revenueCents),
      estimatedCostCzk: fromCents(toCents(data.totals!.estimated)),
      actualCostCzk: fromCents(toCents(data.totals!.actual)),
      costUsedCzk: fromCents(costCents),
      grossContributionCzk: fromCents(grossCents),
      grossMarginPercent: revenueCents > 0 ? marginPercentFromPrice(revenueCents, costCents) : null,
      events: Number(data.totals!.events),
      eventsWithActualCost: Number(data.totals!.actual_events),
      eventsWithoutCost: Number(data.totals!.uncosted_events),
      activeClients: Number(data.counts!.clients),
      activeAssistants: Number(data.counts!.assistants),
      avgRevenuePerClientCzk:
        Number(data.counts!.clients) > 0 ? fromCents(Math.round(revenueCents / Number(data.counts!.clients))) : null,
      avgCostPerAssistantCzk:
        Number(data.counts!.assistants) > 0 ? fromCents(Math.round(costCents / Number(data.counts!.assistants))) : null,
    },
    byClient: decorate(data.byClient),
    byTariff: decorate(data.byTariff),
    unprofitableClients: decorate(data.byClient.filter((r) => toCents(String(r.revenue)) < toCents(String(r.cost)))),
  });
});

/* ------------------------------------------------------------------ */
/* Náklady poskytovatele + rekonsiliace + úpravy                        */
/* ------------------------------------------------------------------ */

pricingAdminRouter.get("/provider-costs", async (req, res) => {
  const user = req.user!;
  const status = typeof req.query.status === "string" && req.query.status ? req.query.status : null;
  const data = await withTenant(adminCtx(user), async (q) => {
    const rows = await q<Record<string, unknown>>(
      `SELECT p.id, p.usage_event_id, u.external_id, u.client_id, c.company_name,
              u.assistant_id, p.provider, p.estimated_czk, p.actual_amount, p.actual_currency,
              p.actual_czk, p.fx_rate, p.status, p.source, p.updated_at
         FROM provider_cost_records p
         JOIN usage_events u ON u.id = p.usage_event_id
         JOIN clients c ON c.id = u.client_id
        WHERE ($1::text IS NULL OR p.status = $1)
        ORDER BY p.updated_at DESC LIMIT 200`,
      [status],
    );
    return rows;
  });
  res.json({ records: data });
});

const reconcileSchema = z.object({
  actualAmount: moneyInput,
  actualCurrency: z.enum(["CZK", "USD", "EUR"]),
  fxRate: z.union([z.number().positive(), z.string().regex(/^\d+(\.\d+)?$/)]).optional(),
  reason: z.string().max(500).optional(),
});

pricingAdminRouter.post("/provider-costs/:usageEventId/reconcile", async (req, res) => {
  const parsed = reconcileSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Neplatná rekonsiliace." });
  const user = req.user!;
  const updated = await withTenant(adminCtx(user), async (q) => {
    const usage = await one<{ id: string; client_id: string; occurred_at: string }>(
      q,
      `SELECT id, client_id, occurred_at::text AS occurred_at FROM usage_events WHERE id = $1`,
      [req.params.usageEventId],
    );
    if (!usage) return null;
    const onDate = usage.occurred_at.slice(0, 10);
    let actualCzk: string | null = null;
    let fxRate: string | null = null;
    let status = "manual";
    if (parsed.data.actualCurrency === "CZK") {
      actualCzk = String(parsed.data.actualAmount);
      fxRate = "1";
    } else if (parsed.data.fxRate !== undefined) {
      // Ruční přepis kurzu má přednost před kurzovním lístkem (audit níže).
      const converted = dec(parsed.data.actualAmount) * dec(parsed.data.fxRate) / 100000000n;
      actualCzk = decToString(converted);
      fxRate = String(parsed.data.fxRate);
    } else {
      const converted = await convertAmountToCzkCents(q, parsed.data.actualAmount, parsed.data.actualCurrency, onDate);
      if (converted) {
        actualCzk = decToString(decFromCents(converted.cents));
        fxRate = converted.rate;
      } else {
        status = "unconverted";
      }
    }
    const rows = await q<Record<string, unknown>>(
      `INSERT INTO provider_cost_records
         (usage_event_id, provider, estimated_czk, actual_amount, actual_currency, actual_czk,
          fx_rate, fx_base, fx_quote, status, source, snapshot, created_by)
       VALUES ($1,'',NULL,$2,$3,$4,$5,$6,$7,$8,'manual',$9,$10)
       ON CONFLICT (usage_event_id) DO UPDATE SET
         actual_amount = EXCLUDED.actual_amount,
         actual_currency = EXCLUDED.actual_currency,
         actual_czk = EXCLUDED.actual_czk,
         fx_rate = EXCLUDED.fx_rate,
         fx_base = EXCLUDED.fx_base,
         fx_quote = EXCLUDED.fx_quote,
         status = EXCLUDED.status,
         source = 'manual',
         snapshot = provider_cost_records.snapshot || EXCLUDED.snapshot,
         updated_at = now()
       RETURNING id, usage_event_id, actual_amount, actual_currency, actual_czk, fx_rate, status`,
      [
        usage.id,
        String(parsed.data.actualAmount),
        parsed.data.actualCurrency,
        actualCzk,
        fxRate,
        parsed.data.actualCurrency,
        "CZK",
        status,
        JSON.stringify({ reconciliation: { by: user.email, reason: parsed.data.reason ?? "" } }),
        user.id,
      ],
    );
    await audit(q, user, "pricing.provider_cost_reconciled", "provider_cost_record", String(rows[0].id), usage.client_id, {
      actualAmount: String(parsed.data.actualAmount),
      actualCurrency: parsed.data.actualCurrency,
      actualCzk,
      status,
    });
    return rows[0];
  });
  if (!updated) return res.status(404).json({ error: "Usage událost nenalezena." });
  res.json({ record: updated });
});

pricingAdminRouter.get("/adjustments", async (req, res) => {
  const user = req.user!;
  const clientId = typeof req.query.client_id === "string" && req.query.client_id ? req.query.client_id : null;
  const data = await withTenant(adminCtx(user), async (q) => {
    const rows = await q<Record<string, unknown>>(
      `SELECT id, client_id, usage_event_id, assistant_id, kind, amount_czk, reason, metadata, created_at
         FROM financial_adjustments
        WHERE ($1::uuid IS NULL OR client_id = $1)
        ORDER BY created_at DESC LIMIT 200`,
      [clientId],
    );
    return rows;
  });
  res.json({ adjustments: data });
});

pricingAdminRouter.post("/adjustments", async (req, res) => {
  const parsed = z
    .object({
      clientId: z.string().uuid(),
      usageEventId: z.string().uuid().nullable().optional(),
      assistantId: z.string().uuid().nullable().optional(),
      kind: z.enum(["credit", "debit", "waiver", "correction", "refund"]),
      amountCzk: z.union([z.number(), z.string().regex(/^-?\d+(\.\d+)?$/)]),
      reason: z.string().trim().min(1).max(1000),
    })
    .safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Neplatná úprava." });
  const user = req.user!;
  const created = await withTenant(adminCtx(user), async (q) => {
    const rows = await q<Record<string, unknown>>(
      `INSERT INTO financial_adjustments (client_id, usage_event_id, assistant_id, kind, amount_czk, reason, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, client_id, kind, amount_czk, reason, created_at`,
      [
        parsed.data.clientId,
        parsed.data.usageEventId ?? null,
        parsed.data.assistantId ?? null,
        parsed.data.kind,
        String(parsed.data.amountCzk),
        parsed.data.reason,
        user.id,
      ],
    );
    await audit(q, user, "pricing.adjustment_created", "financial_adjustment", String(rows[0].id), parsed.data.clientId, {
      kind: parsed.data.kind,
      amountCzk: String(parsed.data.amountCzk),
    });
    const amountCents = Math.abs(toCents(parsed.data.amountCzk));
    const base = {
      clientId: parsed.data.clientId,
      assistantId: parsed.data.assistantId ?? null,
      usageEventId: parsed.data.usageEventId ?? null,
      createdBy: user.id,
      source: "adjustment",
      metadata: { adjustmentId: String(rows[0].id), kind: parsed.data.kind, reason: parsed.data.reason },
    };
    if (parsed.data.kind === "credit" || parsed.data.kind === "refund") {
      await addClientCredit(q, {
        ...base,
        amountCents,
        type: parsed.data.kind === "refund" ? "refund" : "adjustment_credit",
        idempotencyKey: `adjustment:${String(rows[0].id)}:credit`,
      });
    } else if (parsed.data.kind === "debit") {
      await deductClientCredit(q, {
        ...base,
        amountCents,
        idempotencyKey: `adjustment:${String(rows[0].id)}:debit`,
      });
    } else if (parsed.data.kind === "waiver") {
      await writeLedger(q, {
        ...base,
        type: "waiver",
        amountCzk: fromCents(amountCents),
        idempotencyKey: `adjustment:${String(rows[0].id)}:waiver`,
      });
    } else {
      await writeLedger(q, {
        ...base,
        type: "correction",
        amountCzk: String(parsed.data.amountCzk),
        idempotencyKey: `adjustment:${String(rows[0].id)}:correction`,
      });
    }
    return rows[0];
  });
  res.status(201).json({ adjustment: created });
});

/* ------------------------------------------------------------------ */
/* Komerční enforcement: limity asistentů, ledger, kredit, reaktivace */
/* ------------------------------------------------------------------ */

pricingAdminRouter.get("/assistant-limits", async (req, res) => {
  const user = req.user!;
  const clientId = typeof req.query.client_id === "string" && req.query.client_id ? req.query.client_id : null;
  const data = await withTenant(adminCtx(user), async (q) => {
    const rows = await q<Record<string, unknown>>(
      `SELECT l.id, l.assistant_id, a.name AS assistant_name, l.client_id, c.company_name,
              l.dimension, l.monthly_limit, l.spending_limit_czk, l.created_at, l.updated_at
         FROM assistant_usage_limits l
         JOIN assistants a ON a.id = l.assistant_id
         JOIN clients c ON c.id = l.client_id
        WHERE ($1::uuid IS NULL OR l.client_id = $1)
        ORDER BY c.company_name, a.name, l.dimension`,
      [clientId],
    );
    return rows;
  });
  res.json({ limits: data });
});

pricingAdminRouter.put("/assistant-limits/:assistantId", async (req, res) => {
  const parsed = z
    .object({
      dimension: z.string().trim().min(1).max(80).default("voice_minutes"),
      monthlyLimit: moneyInput,
      spendingLimitCzk: moneyInput.nullable().optional(),
    })
    .safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Neplatný limit asistenta." });
  const user = req.user!;
  const saved = await withTenant(adminCtx(user), async (q) => {
    const assistant = await one<{ id: string; client_id: string }>(
      q,
      `SELECT id, client_id FROM assistants WHERE id = $1`,
      [req.params.assistantId],
    );
    if (!assistant) return null;
    const rows = await q<Record<string, unknown>>(
      `INSERT INTO assistant_usage_limits
         (assistant_id, client_id, dimension, monthly_limit, spending_limit_czk, created_by, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,now())
       ON CONFLICT (assistant_id, dimension) DO UPDATE SET
         monthly_limit = EXCLUDED.monthly_limit,
         spending_limit_czk = EXCLUDED.spending_limit_czk,
         updated_at = now()
       RETURNING id, assistant_id, client_id, dimension, monthly_limit, spending_limit_czk`,
      [
        assistant.id,
        assistant.client_id,
        parsed.data.dimension,
        String(parsed.data.monthlyLimit),
        parsed.data.spendingLimitCzk === undefined || parsed.data.spendingLimitCzk === null
          ? null
          : String(parsed.data.spendingLimitCzk),
        user.id,
      ],
    );
    await audit(q, user, "pricing.assistant_limit_set", "assistant_usage_limit", String(rows[0].id), assistant.client_id, {
      assistantId: assistant.id,
      dimension: parsed.data.dimension,
      monthlyLimit: String(parsed.data.monthlyLimit),
    });
    return rows[0];
  });
  if (!saved) return res.status(404).json({ error: "Asistent nenalezen." });
  res.json({ limit: saved });
});

pricingAdminRouter.delete("/assistant-limits/:id", async (req, res) => {
  const user = req.user!;
  const deleted = await withTenant(adminCtx(user), async (q) => {
    const rows = await q<{ id: string; client_id: string }>(
      `DELETE FROM assistant_usage_limits WHERE id = $1 RETURNING id, client_id`,
      [req.params.id],
    );
    if (rows[0]) {
      await audit(q, user, "pricing.assistant_limit_deleted", "assistant_usage_limit", rows[0].id, rows[0].client_id, {});
    }
    return rows[0] ?? null;
  });
  if (!deleted) return res.status(404).json({ error: "Limit nenalezen." });
  res.json({ deleted: true });
});

pricingAdminRouter.get("/ledger", async (req, res) => {
  const user = req.user!;
  const clientId = typeof req.query.client_id === "string" && req.query.client_id ? req.query.client_id : null;
  const type = typeof req.query.type === "string" && req.query.type ? req.query.type : null;
  const limit = Math.min(500, Math.max(1, Number(req.query.limit ?? 100) || 100));
  const data = await withTenant(adminCtx(user), async (q) => {
    const rows = await q<Record<string, unknown>>(
      `SELECT id, client_id, assistant_id, agreement_id, tariff_id, tariff_version, usage_event_id,
              type, amount_czk, currency, idempotency_key, metadata, occurred_at, created_at, source
         FROM financial_ledger
        WHERE ($1::uuid IS NULL OR client_id = $1) AND ($2::text IS NULL OR type = $2)
        ORDER BY occurred_at DESC, created_at DESC LIMIT $3`,
      [clientId, type, limit],
    );
    return rows;
  });
  res.json({ entries: data });
});

pricingAdminRouter.get("/enforcement-states", async (req, res) => {
  const user = req.user!;
  const clientId = typeof req.query.client_id === "string" && req.query.client_id ? req.query.client_id : null;
  const data = await withTenant(adminCtx(user), async (q) => {
    const rows = await q<Record<string, unknown>>(
      `SELECT id, client_id, assistant_id, dimension, period, state, percent, threshold_percent, reason, updated_at
         FROM usage_limit_states
        WHERE ($1::uuid IS NULL OR client_id = $1)
        ORDER BY updated_at DESC LIMIT 200`,
      [clientId],
    );
    return rows;
  });
  res.json({ states: data });
});

pricingAdminRouter.get("/clients/:clientId/financial-overview", async (req, res) => {
  const user = req.user!;
  const clientId = req.params.clientId;
  const data = await withTenant(adminCtx(user), async (q) => {
    const client = await one<Record<string, unknown>>(
      q,
      `SELECT id, company_name, billing_model, credit_balance_czk, monthly_budget_czk,
              post_budget_enabled, status, created_at
         FROM clients WHERE id = $1`,
      [clientId],
    );
    if (!client) return null;
    const today = new Date().toISOString().slice(0, 10);
    const period = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Prague", year: "numeric", month: "2-digit" }).format(new Date());
    const agreement = await resolveActiveAgreement(q, clientId, today);
    let tariff: Record<string, unknown> | null = null;
    let lines: Record<string, unknown>[] = [];
    if (agreement) {
      const resolved = await tariffLinesForAgreement(q, agreement);
      tariff = resolved.tariff;
      lines = resolved.lines;
    }
    const dimensions = ["voice_minutes", "sms", "whatsapp_messages", "email"].map((dimension) => {
      const u = dimensionUsage(dimension);
      return { dimension, service: u.service, unit: u.unit, label: u.label };
    });
    const usageByDimension = [];
    for (const d of dimensions) {
      const row = await one<{ quantity: string; amount: string; events: string }>(
        q,
        `SELECT coalesce(sum(quantity),0)::text AS quantity, coalesce(sum(amount_czk),0)::text AS amount, count(*)::text AS events
           FROM usage_events WHERE client_id = $1 AND budget_period = $2 AND service = $3 AND unit = $4`,
        [clientId, period, d.service, d.unit],
      );
      usageByDimension.push({ ...d, quantity: Number(row?.quantity ?? 0), amountCzk: Number(row?.amount ?? 0), events: Number(row?.events ?? 0) });
    }
    const assistants = await q<Record<string, unknown>>(
      `SELECT a.id, a.name, a.status, a.budget_paused,
              coalesce(sum(u.quantity) FILTER (WHERE u.service = 'vapi'),0)::text AS voice_quantity,
              coalesce(sum(u.amount_czk),0)::text AS amount_czk
         FROM assistants a
         LEFT JOIN usage_events u ON u.assistant_id = a.id AND u.budget_period = $2
        WHERE a.client_id = $1
        GROUP BY a.id ORDER BY a.name`,
      [clientId, period],
    );
    const providerTotals = await one<{ estimated: string; actual: string }>(
      q,
      `SELECT coalesce(sum(coalesce(pcr.estimated_czk, u.provider_cost_czk, u.cost_czk, 0)),0)::text AS estimated,
              coalesce(sum(pcr.actual_czk),0)::text AS actual
         FROM usage_events u
         LEFT JOIN provider_cost_records pcr ON pcr.usage_event_id = u.id
        WHERE u.client_id = $1 AND u.budget_period = $2`,
      [clientId, period],
    );
    const states = await q<Record<string, unknown>>(
      `SELECT assistant_id, dimension, state, percent, reason, updated_at
         FROM usage_limit_states WHERE client_id = $1 AND period = $2 ORDER BY dimension, assistant_id`,
      [clientId, period],
    );
    const limits = await q<Record<string, unknown>>(
      `SELECT id, assistant_id, dimension, monthly_limit, spending_limit_czk
         FROM assistant_usage_limits WHERE client_id = $1 ORDER BY dimension`,
      [clientId],
    );
    const ledger = await q<Record<string, unknown>>(
      `SELECT id, type, amount_czk, currency, usage_event_id, assistant_id, occurred_at, source, metadata
         FROM financial_ledger WHERE client_id = $1 ORDER BY occurred_at DESC LIMIT 30`,
      [clientId],
    );
    return {
      client: { ...client, credit_balance_czk: Number(client.credit_balance_czk) },
      period,
      agreement,
      tariff,
      tariffLines: lines,
      usageByDimension,
      assistants: assistants.map((a) => ({ ...a, voice_quantity: Number(a.voice_quantity), amount_czk: Number(a.amount_czk) })),
      providerCosts: {
        estimatedCzk: Number(providerTotals?.estimated ?? 0),
        actualCzk: Number(providerTotals?.actual ?? 0),
      },
      states,
      assistantLimits: limits,
      ledger,
      prepaidBalanceCzk: Number(client.credit_balance_czk),
    };
  });
  if (!data) return res.status(404).json({ error: "Klient nenalezen." });
  res.json(data);
});

const creditBodySchema = z.object({
  amountCzk: z.union([z.number().positive(), z.string().regex(/^\d+(\.\d+)?$/)]),
  currency: z.enum(["CZK"]).optional(),
  reason: z.string().trim().max(500).optional(),
  idempotencyKey: z.string().trim().min(8).max(200).optional(),
});

pricingAdminRouter.post("/clients/:clientId/credit", async (req, res) => {
  const parsed = creditBodySchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Neplatná částka kreditu." });
  const user = req.user!;
  const clientId = req.params.clientId;
  const amountCents = toCents(parsed.data.amountCzk);
  if (amountCents <= 0) return res.status(400).json({ error: "Částka musí být větší než 0." });
  const key = parsed.data.idempotencyKey ?? `manual-credit-${randomUUID()}`;
  try {
    const result = await withCommercialLock(clientId, () =>
      withTenant(adminCtx(user), async (q) => {
        const exists = await one(q, `SELECT id FROM clients WHERE id = $1`, [clientId]);
        if (!exists) return null;
        const credit = await addClientCredit(q, {
          clientId,
          amountCents,
          type: "credit_addition",
          idempotencyKey: key,
          actorUserId: user.id,
          source: "admin",
          metadata: { reason: parsed.data.reason ?? "" },
        });
        if (!credit.duplicate) {
          await audit(q, user, "pricing.credit_added", "client", clientId, clientId, {
            amountCzk: fromCents(amountCents),
            balanceAfterCzk: fromCents(credit.balanceCents),
            idempotencyKey: key,
          });
        }
        return credit;
      }),
    );
    if (!result) return res.status(404).json({ error: "Klient nenalezen." });
    res.status(result.duplicate ? 200 : 201).json({
      balanceCzk: fromCents(result.balanceCents),
      duplicate: result.duplicate,
    });
  } catch {
    res.status(500).json({ error: "Kredit se nepodařilo připsat." });
  }
});

/* ------------------------------------------------------------------ */
/* Hybridní stropy asistentů (fáze 2)                                  */
/* ------------------------------------------------------------------ */

pricingAdminRouter.patch("/agreements/:id/hybrid-caps", async (req, res) => {
  const parsed = z
    .object({
      dimension: z.string().trim().min(1).max(80),
      assistantId: z.string().uuid(),
      quantity: z.union([z.number().nonnegative().max(1_000_000_000), z.string().regex(/^\d+(\.\d+)?$/)]).nullable(),
    })
    .safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Neplatný požadavek." });
  const user = req.user!;
  const result = await withTenant(adminCtx(user), async (q) => {
    const agreement = await one<{ id: string; client_id: string; allowance_mode: string; hybrid_assistant_caps: Record<string, Record<string, number>> }>(
      q,
      `SELECT id, client_id, allowance_mode, hybrid_assistant_caps FROM customer_agreements WHERE id = $1 FOR UPDATE`,
      [req.params.id],
    );
    if (!agreement) return null;
    const assistant = await one<{ id: string }>(
      q,
      `SELECT id FROM assistants WHERE id = $1 AND client_id = $2`,
      [parsed.data.assistantId, agreement.client_id],
    );
    if (!assistant) return { invalid: true as const };
    const caps: Record<string, Record<string, number>> = { ...(agreement.hybrid_assistant_caps ?? {}) };
    const dim = { ...(caps[parsed.data.dimension] ?? {}) };
    if (parsed.data.quantity === null) delete dim[parsed.data.assistantId];
    else dim[parsed.data.assistantId] = Number(parsed.data.quantity);
    caps[parsed.data.dimension] = dim;
    await q(`UPDATE customer_agreements SET hybrid_assistant_caps = $2::jsonb WHERE id = $1`, [
      agreement.id,
      JSON.stringify(caps),
    ]);
    await audit(q, user, "pricing.hybrid_cap_updated", "customer_agreement", agreement.id, agreement.client_id, {
      dimension: parsed.data.dimension,
      assistantId: parsed.data.assistantId,
      quantity: parsed.data.quantity,
      allowanceMode: agreement.allowance_mode,
    });
    return { id: agreement.id, hybridAssistantCaps: caps };
  });
  if (!result) return res.status(404).json({ error: "Dohoda nenalezena." });
  if ("invalid" in result) return res.status(400).json({ error: "Asistent nepatří k dohodě klienta." });
  res.json(result);
});

/* ------------------------------------------------------------------ */
/* Automatické opakované účtování (fáze 2, migrace 034)                */
/* ------------------------------------------------------------------ */

const subscriptionCreateSchema = z.object({
  clientId: z.string().uuid(),
  agreementId: z.string().uuid(),
  billingDay: z.number().int().min(1).max(31).optional(),
  periodMonths: z.number().int().min(1).max(24).optional(),
  prorationEnabled: z.boolean().optional(),
  maxAttempts: z.number().int().min(1).max(10).optional(),
  paymentMethod: z.enum(["none", "prepaid_credit", "manual", "gateway"]).optional(),
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

pricingAdminRouter.post("/subscriptions", async (req, res) => {
  const parsed = subscriptionCreateSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Neplatný požadavek." });
  const user = req.user!;
  const input = parsed.data;
  const result = await withTenant(adminCtx(user), async (q) => {
    const agreement = await one<{ id: string; client_id: string; tariff_id: string }>(
      q,
      `SELECT a.id, a.client_id, a.tariff_id FROM customer_agreements a WHERE a.id = $1`,
      [input.agreementId],
    );
    if (!agreement || agreement.client_id !== input.clientId) return { status: 400 as const };
    const existing = await one<{ id: string }>(
      q,
      `SELECT id FROM billing_subscriptions WHERE agreement_id = $1`,
      [input.agreementId],
    );
    if (existing) return { status: 409 as const, subscriptionId: existing.id };
    const tariff = await one<{ commercial_model: string }>(
      q,
      `SELECT commercial_model FROM tariffs WHERE id = $1`,
      [agreement.tariff_id],
    );
    const anchor = input.startDate ?? pragueToday();
    const billingDay = input.billingDay ?? Number(anchor.slice(8, 10));
    const periodMonths = input.periodMonths ?? 1;
    const nextBillingDate = input.prorationEnabled
      ? cycleStartBefore(anchor, periodMonths, billingDay)
      : firstBillingDate(anchor, periodMonths, billingDay);
    const paymentMethod =
      input.paymentMethod ?? (String(tariff?.commercial_model ?? "") === "prepaid" ? "prepaid_credit" : "none");
    const created = await one<Record<string, unknown>>(
      q,
      `INSERT INTO billing_subscriptions (
         client_id, agreement_id, status, period_months, billing_day, anchor_date,
         next_billing_date, proration_enabled, max_attempts, payment_method, created_by)
       VALUES ($1,$2,'active',$3,$4,$5,$6,$7,$8,$9,$10)
       RETURNING *`,
      [
        input.clientId, input.agreementId, periodMonths, billingDay, anchor, nextBillingDate,
        input.prorationEnabled ?? false, input.maxAttempts ?? 3, paymentMethod, user.id,
      ],
    );
    await audit(q, user, "pricing.subscription_created", "billing_subscription", String(created!.id), input.clientId, {
      agreementId: input.agreementId, nextBillingDate, periodMonths, billingDay, paymentMethod,
    });
    return { status: 201 as const, subscription: created };
  });
  if (result.status === 400) return res.status(400).json({ error: "Dohoda nepatří klientovi." });
  if (result.status === 409) return res.status(409).json({ error: "Pro tuto dohodu už plán existuje.", subscriptionId: result.subscriptionId });
  res.status(201).json({ subscription: result.subscription });
});

pricingAdminRouter.get("/subscriptions", async (req, res) => {
  const user = req.user!;
  const clientId = typeof req.query.client_id === "string" && req.query.client_id ? req.query.client_id : null;
  const data = await withTenant(adminCtx(user), async (q) => {
    const rows = await q<Record<string, unknown>>(
      `SELECT s.*, c.company_name,
              (SELECT amount_czk FROM subscription_charges ch
                WHERE ch.subscription_id = s.id ORDER BY ch.created_at DESC LIMIT 1) AS last_charge_amount,
              (SELECT status FROM subscription_charges ch
                WHERE ch.subscription_id = s.id ORDER BY ch.created_at DESC LIMIT 1) AS last_charge_status
         FROM billing_subscriptions s
         JOIN clients c ON c.id = s.client_id
        WHERE ($1::uuid IS NULL OR s.client_id = $1)
        ORDER BY s.next_billing_date, s.created_at DESC`,
      [clientId],
    );
    return rows;
  });
  res.json({ subscriptions: data });
});

pricingAdminRouter.get("/subscriptions/:id", async (req, res) => {
  const user = req.user!;
  const data = await withTenant(adminCtx(user), async (q) => {
    const subscription = await one<Record<string, unknown>>(
      q,
      `SELECT * FROM billing_subscriptions WHERE id = $1`,
      [req.params.id],
    );
    if (!subscription) return null;
    const charges = await q<Record<string, unknown>>(
      `SELECT * FROM subscription_charges WHERE subscription_id = $1 ORDER BY period_key DESC LIMIT 50`,
      [req.params.id],
    );
    const totals = await one<Record<string, unknown>>(
      q,
      `SELECT status, count(*)::int AS count, coalesce(sum(amount_czk),0) AS amount_czk
         FROM subscription_charges WHERE subscription_id = $1 GROUP BY status`,
      [req.params.id],
    ).catch(() => null);
    return { subscription, charges, totals };
  });
  if (!data) return res.status(404).json({ error: "Plán nenalezen." });
  res.json(data);
});

async function loadSubscription(req: { params: { id: string } }, user: SessionUser) {
  return withTenant(adminCtx(user), (q) =>
    one<Record<string, unknown>>(q, `SELECT * FROM billing_subscriptions WHERE id = $1`, [req.params.id]),
  );
}

pricingAdminRouter.post("/subscriptions/:id/run-now", async (req, res) => {
  const user = req.user!;
  const sub = await loadSubscription(req, user);
  if (!sub) return res.status(404).json({ error: "Plán nenalezen." });
  const summary = await runSubscriptionNow(String(sub.id), { id: user.id, email: user.email });
  const refreshed = await loadSubscription(req, user);
  res.json({ summary, subscription: refreshed });
});

pricingAdminRouter.post("/subscriptions/:id/retry", async (req, res) => {
  const user = req.user!;
  const sub = await loadSubscription(req, user);
  if (!sub) return res.status(404).json({ error: "Plán nenalezen." });
  const summary = await retrySubscription(String(sub.id), { id: user.id, email: user.email });
  const refreshed = await loadSubscription(req, user);
  res.json({ summary, subscription: refreshed });
});

pricingAdminRouter.post("/subscriptions/:id/:action", async (req, res) => {
  const action = req.params.action;
  if (action !== "pause" && action !== "resume" && action !== "cancel") {
    return res.status(404).json({ error: "Neznámá akce." });
  }
  const user = req.user!;
  const result = await withTenant(adminCtx(user), async (q) => {
    const sub = await one<Record<string, unknown>>(
      q,
      `SELECT * FROM billing_subscriptions WHERE id = $1 FOR UPDATE`,
      [req.params.id],
    );
    if (!sub) return null;
    const status = String(sub.status);
    if (action === "pause") {
      if (status === "cancelled" || status === "expired") return { conflict: true as const };
      await q(`UPDATE billing_subscriptions SET status = 'paused', updated_at = now() WHERE id = $1`, [sub.id]);
    } else if (action === "cancel") {
      if (status === "expired") return { conflict: true as const };
      await q(`UPDATE billing_subscriptions SET status = 'cancelled', updated_at = now() WHERE id = $1`, [sub.id]);
    } else {
      if (status === "cancelled" || status === "expired") return { conflict: true as const };
      let next = isoDateOnly(sub.next_billing_date);
      if (status === "paused") {
        // Pozastavená období se při obnovení neúčtují zpětně.
        next = rollForwardNextBillingDate(next, Number(sub.period_months), Number(sub.billing_day), pragueToday());
      }
      await q(
        `UPDATE billing_subscriptions SET status = 'active', next_billing_date = $2, updated_at = now() WHERE id = $1`,
        [sub.id, next],
      );
    }
    await audit(q, user, `pricing.subscription_${action}d`, "billing_subscription", String(sub.id), String(sub.client_id), {
      fromStatus: status,
      nextBillingDate: String(sub.next_billing_date).slice(0, 10),
    });
    const refreshed = await one<Record<string, unknown>>(
      q,
      `SELECT * FROM billing_subscriptions WHERE id = $1`,
      [sub.id],
    );
    return { subscription: refreshed };
  });
  if (!result) return res.status(404).json({ error: "Plán nenalezen." });
  if ("conflict" in result) return res.status(409).json({ error: "Akce není pro aktuální stav plánu povolena." });
  res.json(result);
});

/* ------------------------------------------------------------------ */
/* Rekonsiliace nákladů poskytovatele (fáze 2)                         */
/* ------------------------------------------------------------------ */

pricingAdminRouter.get("/reconciliation", async (req, res) => {
  const user = req.user!;
  const dateParam = (name: string) =>
    typeof req.query[name] === "string" && /^\d{4}-\d{2}-\d{2}$/.test(req.query[name] as string)
      ? (req.query[name] as string)
      : null;
  const from = dateParam("from");
  const to = dateParam("to");
  const provider = typeof req.query.provider === "string" && req.query.provider ? req.query.provider : null;
  const clientId = typeof req.query.client_id === "string" && req.query.client_id ? req.query.client_id : null;
  const assistantId = typeof req.query.assistant_id === "string" && req.query.assistant_id ? req.query.assistant_id : null;
  const statusFilter = typeof req.query.status === "string" && req.query.status ? req.query.status : null;
  const where = `
    WHERE ($1::date IS NULL OR u.occurred_at >= $1::timestamptz)
      AND ($2::date IS NULL OR u.occurred_at < ($2::date + 1))
      AND ($3::text IS NULL OR pcr.provider = $3)
      AND ($4::uuid IS NULL OR u.client_id = $4)
      AND ($5::uuid IS NULL OR u.assistant_id = $5)
      AND ($6::text IS NULL OR coalesce(pcr.status, 'estimated') = $6)`;
  const params = [from, to, provider, clientId, assistantId, statusFilter];
  const data = await withTenant(adminCtx(user), async (q) => {
    const totals = await one<Record<string, unknown>>(
      q,
      `SELECT count(*)::int AS events,
              coalesce(sum(pcr.estimated_czk),0) AS estimated_czk,
              coalesce(sum(pcr.actual_czk),0) AS actual_czk,
              coalesce(sum(pcr.actual_czk - pcr.estimated_czk) FILTER (WHERE pcr.actual_czk IS NOT NULL AND pcr.estimated_czk IS NOT NULL),0) AS variance_czk,
              count(*) FILTER (WHERE coalesce(pcr.status,'estimated') IN ('estimated','unconverted'))::int AS unreconciled,
              count(*) FILTER (WHERE pcr.status = 'actual')::int AS actual_events,
              count(*) FILTER (WHERE pcr.status = 'unconverted')::int AS unconverted_events,
              count(*) FILTER (WHERE pcr.id IS NULL)::int AS without_record
         FROM usage_events u
         LEFT JOIN provider_cost_records pcr ON pcr.usage_event_id = u.id ${where}`,
      params,
    );
    const byStatus = await q<Record<string, unknown>>(
      `SELECT coalesce(pcr.status,'estimated') AS status, count(*)::int AS count,
              coalesce(sum(pcr.estimated_czk),0) AS estimated_czk,
              coalesce(sum(pcr.actual_czk),0) AS actual_czk
         FROM usage_events u
         LEFT JOIN provider_cost_records pcr ON pcr.usage_event_id = u.id ${where}
        GROUP BY 1 ORDER BY 1`,
      params,
    );
    const rows = await q<Record<string, unknown>>(
      `SELECT pcr.id, pcr.usage_event_id, pcr.provider, pcr.status,
              pcr.estimated_czk, pcr.actual_czk,
              (pcr.actual_czk - pcr.estimated_czk) AS variance_czk,
              pcr.external_ref AS provider_reference, pcr.fx_rate, pcr.updated_at,
              u.occurred_at, u.external_id AS usage_external_id,
              u.client_id, c.company_name, u.assistant_id, a.name AS assistant_name
         FROM provider_cost_records pcr
         JOIN usage_events u ON u.id = pcr.usage_event_id
         LEFT JOIN clients c ON c.id = u.client_id
         LEFT JOIN assistants a ON a.id = u.assistant_id
        WHERE ($1::date IS NULL OR u.occurred_at >= $1::timestamptz)
          AND ($2::date IS NULL OR u.occurred_at < ($2::date + 1))
          AND ($3::text IS NULL OR pcr.provider = $3)
          AND ($4::uuid IS NULL OR u.client_id = $4)
          AND ($5::uuid IS NULL OR u.assistant_id = $5)
          AND ($6::text IS NULL OR coalesce(pcr.status,'estimated') = $6)
        ORDER BY u.occurred_at DESC, pcr.id DESC
        LIMIT 100`,
      params,
    );
    return { totals, byStatus, records: rows };
  });
  res.json(data);
});

/* ------------------------------------------------------------------ */
/* Produkční připravenost (jen admin, bez tajných hodnot)             */
/* ------------------------------------------------------------------ */

pricingAdminRouter.get("/readiness", async (req, res) => {
  const user = req.user!;
  // Každá sekce zvlášť ve vlastní tenant transakci: chyba jedné sekce
  // nesmí otrávit ostatní (aborted transaction v PG).
  const section = async <T>(fn: (q: QueryFn) => Promise<T>): Promise<T | { available: false }> => {
    try {
      return await withTenant(adminCtx(user), fn);
    } catch {
      return { available: false };
    }
  };
  const migrations = await section(async (q) => {
    // rboard_app do schema_migrations nevidí (záměrně); přesné verze
    // patří deploy preflightu s auth rolí. Stav se odvodí z přítomnosti
    // klíčových tabulek viditelných aplikační rolí.
    const tables = await q<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public'
          AND table_name IN ('cost_components','financial_ledger','billing_subscriptions','subscription_charges')`,
    );
    const present = tables.map((r) => r.table_name);
    return {
      applied: null,
      pricingReady: present.includes("cost_components"),
      commercialReady: present.includes("financial_ledger"),
      billingReady: present.includes("billing_subscriptions") && present.includes("subscription_charges"),
      tablesPresent: present,
    };
  });
  const billing = await section(async (q) => {
    const byStatus = await q<Record<string, unknown>>(
      `SELECT status, count(*)::int AS count FROM billing_subscriptions GROUP BY status ORDER BY status`,
    );
    const charges = await q<Record<string, unknown>>(
      `SELECT status, count(*)::int AS count, coalesce(sum(amount_czk),0) AS amount_czk
         FROM subscription_charges GROUP BY status ORDER BY status`,
    );
    const nextDue = await one<{ next_billing_date: string | null }>(
      q,
      `SELECT min(next_billing_date)::text AS next_billing_date FROM billing_subscriptions WHERE status = 'active'`,
    );
    return { byStatus, charges, nextDue: nextDue?.next_billing_date ?? null };
  });
  const reconciliation = await section(async (q) => {
    const rows = await q<Record<string, unknown>>(
      `SELECT status, count(*)::int AS count FROM provider_cost_records GROUP BY status ORDER BY status`,
    );
    const voiceDefault = await one<{ id: string }>(
      q,
      `SELECT id FROM cost_components WHERE code = 'vapi-voice-default'`,
    ).catch(() => null);
    return { byStatus: rows, voiceDefaultComponent: Boolean(voiceDefault) };
  });
  res.json({
    migrations,
    billing,
    reconciliation,
    paymentGateway: { kind: process.env.RBOARD_PAYMENT_GATEWAY ?? "none", configured: (process.env.RBOARD_PAYMENT_GATEWAY ?? "none") !== "none" },
    vapi: { configured: vapiConfigured() },
    generatedAt: new Date().toISOString(),
  });
});

/* ------------------------------------------------------------------ */
/* Ukončení běžícího hovoru (live call control, jen admin)             */
/* ------------------------------------------------------------------ */

pricingAdminRouter.post("/calls/:externalId/stop", async (req, res) => {
  const parsed = z.object({ reason: z.string().trim().max(500).optional() }).safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ error: "Neplatný požadavek." });
  const user = req.user!;
  const result = await withTenant(adminCtx(user), async (q) => {
    const call = await one<{ id: string; client_id: string; assistant_id: string | null; external_id: string }>(
      q,
      `SELECT id, client_id, assistant_id, external_id FROM calls WHERE external_id = $1`,
      [req.params.externalId],
    );
    if (!call) return { status: 404 as const };
    const assistant = call.assistant_id
      ? await one<{ external_id: string | null }>(q, `SELECT external_id FROM assistants WHERE id = $1`, [call.assistant_id])
      : null;
    const stopped = await stopActiveCall({
      callExternalId: call.external_id,
      expectedAssistantExternalId: assistant?.external_id ?? null,
    });
    await audit(q, user, "pricing.call_stop_requested", "call", call.id, call.client_id, {
      externalId: call.external_id,
      reason: parsed.data.reason ?? "",
      result: stopped,
    });
    if (!stopped.ok) {
      const status = stopped.kind === "not_configured" ? 503 : stopped.kind === "not_active" || stopped.kind === "assistant_mismatch" ? 409 : 502;
      return { status, error: stopped.message };
    }
    return { status: 200 as const, detail: stopped.detail };
  });
  if (result.status === 404) return res.status(404).json({ error: "Hovor nenalezen." });
  if (result.status === 200) return res.json({ stopped: true, detail: result.detail });
  return res.status(result.status).json({ error: result.error });
});

pricingAdminRouter.post("/clients/:clientId/subscription-charge", async (req, res) => {
  const parsed = z
    .object({
      amountCzk: z.union([z.number().nonnegative(), z.string().regex(/^\d+(\.\d+)?$/)]).optional(),
      reason: z.string().trim().max(500).optional(),
      idempotencyKey: z.string().trim().min(8).max(200).optional(),
    })
    .safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Neplatný požadavek." });
  const user = req.user!;
  const clientId = req.params.clientId;
  const key = parsed.data.idempotencyKey ?? `subscription-${randomUUID()}`;
  const result = await withCommercialLock(clientId, () =>
    withTenant(adminCtx(user), async (q) => {
      const client = await one<{ id: string }>(q, `SELECT id FROM clients WHERE id = $1`, [clientId]);
      if (!client) return null;
      if (await ledgerKeyExists(q, `${key}:charge`)) {
        return { duplicate: true, amountCents: 0, balanceCents: 0 };
      }
      const today = new Date().toISOString().slice(0, 10);
      const agreement = await resolveActiveAgreement(q, clientId, today);
      const { tariff } = agreement ? await tariffLinesForAgreement(q, agreement) : { tariff: null };
      const amountCents =
        parsed.data.amountCzk !== undefined
          ? toCents(parsed.data.amountCzk)
          : toCents(
              Number(agreement?.custom_monthly_fee ?? tariff?.monthly_fee ?? 0),
            );
      const isPrepaid = String(tariff?.commercial_model ?? "") === "prepaid";
      await writeLedger(q, {
        clientId,
        agreementId: agreement?.id ?? null,
        tariffId: agreement?.tariff_id ?? null,
        tariffVersion: agreement?.tariff_version ?? null,
        type: "subscription_charge",
        amountCzk: fromCents(amountCents),
        idempotencyKey: `${key}:charge`,
        metadata: { reason: parsed.data.reason ?? "" },
        createdBy: user.id,
        source: "admin",
      });
      let balanceCents = 0;
      if (isPrepaid && amountCents > 0) {
        const deducted = await deductClientCredit(q, {
          clientId,
          amountCents,
          idempotencyKey: `${key}:deduct`,
          agreementId: agreement?.id ?? null,
          tariffId: agreement?.tariff_id ?? null,
          tariffVersion: agreement?.tariff_version ?? null,
          metadata: { reason: parsed.data.reason ?? "", subscriptionChargeKey: key },
        });
        balanceCents = deducted.balanceAfterCents;
      }
      await audit(q, user, "pricing.subscription_charged", "client", clientId, clientId, {
        amountCzk: fromCents(amountCents),
        prepaid: isPrepaid,
      });
      return { duplicate: false, amountCents, balanceCents };
    }),
  );
  if (!result) return res.status(404).json({ error: "Klient nenalezen." });
  res.status(result.duplicate ? 200 : 201).json({
    amountCzk: fromCents(result.amountCents),
    balanceCzk: fromCents(result.balanceCents),
    duplicate: result.duplicate,
  });
});

pricingAdminRouter.post("/assistants/:assistantId/suspend", async (req, res) => {
  const parsed = z.object({ reason: z.string().trim().max(500).optional() }).safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ error: "Neplatný důvod pozastavení." });
  const user = req.user!;
  const result = await withTenant(adminCtx(user), async (q) => {
    const assistant = await one<{ id: string; client_id: string; name: string }>(
      q,
      `SELECT id, client_id, name FROM assistants WHERE id = $1`,
      [req.params.assistantId],
    );
    if (!assistant) return null;
    const paused = await pauseAssistantsForLimit(q, assistant.client_id, [assistant.id]);
    const period = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Prague", year: "numeric", month: "2-digit" }).format(new Date());
    await upsertLimitState(q, {
      clientId: assistant.client_id,
      assistantId: assistant.id,
      dimension: "voice_minutes",
      period,
      state: "MANUAL_OVERRIDE",
      percent: 0,
      reason: parsed.data.reason ?? "manual_suspend",
    });
    await audit(q, user, "pricing.assistant_suspended_manual", "assistant", assistant.id, assistant.client_id, {
      reason: parsed.data.reason ?? "",
      paused: paused.paused,
    });
    return { assistantId: assistant.id, paused: paused.paused, remote: paused.remote };
  });
  if (!result) return res.status(404).json({ error: "Asistent nenalezen." });
  res.json(result);
});

pricingAdminRouter.post("/assistants/:assistantId/reactivate", async (req, res) => {
  const user = req.user!;
  const outcome = await withTenant(adminCtx(user), async (q) => {
    const assistant = await one<{ id: string; client_id: string; name: string }>(
      q,
      `SELECT id, client_id, name FROM assistants WHERE id = $1 FOR UPDATE`,
      [req.params.assistantId],
    );
    if (!assistant) return { status: 404 as const };
    const today = new Date().toISOString().slice(0, 10);
    const assessment = await assessCommercial(q, {
      clientId: assistant.client_id,
      assistantId: assistant.id,
      dimension: "voice_minutes",
      onDate: today,
    });
    const evaluation = evaluateCommercialState(assessment, {
      usedShared: assessment.usedShared,
      usedAssistant: assessment.usedAssistant,
      spentCents: assessment.spentBeforeCents,
      balanceCents: assessment.balanceCents,
    });
    if (evaluation.state === "LIMIT_REACHED") {
      return { status: 409 as const, body: { error: "Limit stále platí – reaktivace není možná.", state: evaluation.state, reasons: evaluation.reasons } };
    }
    const resumed = await resumeAssistantsForLimit(q, assistant.client_id, [assistant.id]);
    const period = today.slice(0, 7);
    await upsertLimitState(q, {
      clientId: assistant.client_id,
      assistantId: assistant.id,
      dimension: "voice_minutes",
      period,
      state: evaluation.state === "WARNING" ? "WARNING" : "ACTIVE",
      percent: evaluation.percent,
      reason: "reactivated_after_limit_check",
      resetThreshold: true,
    });
    await audit(q, user, "pricing.assistant_reactivated", "assistant", assistant.id, assistant.client_id, {
      resumed: resumed.resumed,
      evaluationState: evaluation.state,
      percent: evaluation.percent,
    });
    return { status: 200 as const, body: { assistantId: assistant.id, resumed: resumed.resumed, remote: resumed.remote, state: evaluation.state } };
  });
  if (outcome.status === 404) return res.status(404).json({ error: "Asistent nenalezen." });
  if (outcome.status === 409) return res.status(409).json(outcome.body);
  return res.json(outcome.body);
});

/* ------------------------------------------------------------------ */
/* Portál: komerční přehled klienta (jen jeho vlastní prodejní údaje)   */
/* ------------------------------------------------------------------ */

export const pricingPortalRouter = Router();
pricingPortalRouter.use(requireClient);

const DIMENSION_USAGE: Record<string, { service: string; unit: string }> = {
  voice_minutes: { service: "vapi", unit: "minute" },
  sms: { service: "sms", unit: "message" },
  whatsapp_messages: { service: "whatsapp", unit: "message" },
  whatsapp: { service: "whatsapp", unit: "message" },
};

pricingPortalRouter.get("/", async (req, res) => {
  const user = req.user!;
  const clientId = user.clientId;
  if (!clientId) return res.status(403).json({ error: "Chybí kontext klienta." });
  const ctx = { userId: user.id, role: "client" as const, clientId };
  const data = await withTenant(ctx, async (q) => {
    const today = new Date().toISOString().slice(0, 10);
    const agreement = await resolveActiveAgreement(q, clientId, today);
    const budget = await budgetProfile(q, clientId);
    const credit = await one<{ credit_balance_czk: string }>(
      q,
      `SELECT credit_balance_czk FROM clients WHERE id = $1`,
      [clientId],
    );
    if (!agreement) {
      return {
        agreement: null,
        lines: [],
        budget,
        prepaidBalanceCzk: credit ? Number(credit.credit_balance_czk) : 0,
        creditBalanceCzk: credit ? Number(credit.credit_balance_czk) : 0,
        thresholds: null,
        enforcement: null,
      };
    }
    const { tariff, lines } = await tariffLinesForAgreement(q, agreement);
    const period = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Prague", year: "numeric", month: "2-digit" }).format(new Date());
    const usedRows = await q<{ service: string; unit: string; quantity: string }>(
      `SELECT service, unit, coalesce(sum(quantity),0)::text AS quantity
         FROM usage_events WHERE client_id = $1 AND budget_period = $2 GROUP BY service, unit`,
      [clientId, period],
    );
    const usedFor = (dimension: string) => {
      const mapped = DIMENSION_USAGE[dimension];
      const row = mapped
        ? usedRows.find((r) => r.service === mapped.service && r.unit === mapped.unit)
        : usedRows.find((r) => r.service === dimension);
      return row ? Number(row.quantity) : 0;
    };
    const enforcementState = await one<{ state: string; percent: string; reason: string }>(
      q,
      `SELECT state, percent::text AS percent, reason FROM usage_limit_states
        WHERE client_id = $1 AND assistant_id = $2 AND dimension = 'voice_minutes' AND period = $3`,
      [clientId, CUSTOMER_SCOPE_ASSISTANT, period],
    );
    const overrides = agreement.overrides ?? {};
    const commercialLines = lines.map((l) => {
      const dimension = String(l.dimension);
      const override = (overrides[dimension] as Record<string, unknown> | undefined) ?? {};
      const included =
        override.included_quantity !== undefined ? Number(override.included_quantity) : Number(l.included_quantity ?? 0);
      const used = usedFor(dimension);
      return {
        dimension,
        unit: String(l.unit),
        includedQuantity: included,
        usedQuantity: used,
        remainingQuantity: Math.max(0, included - used),
        overageUnitPrice: override.unit_price !== undefined ? Number(override.unit_price) : Number(l.overage_unit_price ?? 0),
        currency: String(l.currency ?? tariff?.currency ?? "CZK"),
        hardLimitQuantity:
          l.hard_limit_quantity === null || l.hard_limit_quantity === undefined
            ? null
            : Number(l.hard_limit_quantity),
        overageEnabled:
          override.overage_enabled !== undefined
            ? Boolean(override.overage_enabled)
            : l.overage_enabled !== null && l.overage_enabled !== undefined
              ? Boolean(l.overage_enabled)
              : tariff?.overage_enabled !== null && tariff?.overage_enabled !== undefined
                ? Boolean(tariff.overage_enabled)
                : true,
      };
    });
    return {
      agreement: {
        tariffName: String(tariff?.name ?? "Tarif"),
        commercialModel: String(tariff?.commercial_model ?? ""),
        tariffVersion: agreement.tariff_version,
        monthlyFeeCzk:
          agreement.custom_monthly_fee !== null && agreement.custom_monthly_fee !== undefined
            ? Number(agreement.custom_monthly_fee)
            : Number(tariff?.monthly_fee ?? 0),
        currency: String(tariff?.currency ?? "CZK"),
        status: "active",
        effectiveFrom: today,
      },
      lines: commercialLines,
      budget,
      prepaidBalanceCzk: credit ? Number(credit.credit_balance_czk) : 0,
      creditBalanceCzk: credit ? Number(credit.credit_balance_czk) : 0,
      thresholds: {
        minBalanceCzk: Number(agreement.min_balance_czk ?? 0),
        suspensionThresholdCzk: Number(agreement.suspension_threshold_czk ?? 0),
        lowBalanceThresholdCzk:
          agreement.low_balance_threshold_czk === null || agreement.low_balance_threshold_czk === undefined
            ? null
            : Number(agreement.low_balance_threshold_czk),
      },
      enforcement: enforcementState,
    };
  });
  res.json(data);
});

pricingPortalRouter.get("/ledger", async (req, res) => {
  const user = req.user!;
  const clientId = user.clientId;
  if (!clientId) return res.status(403).json({ error: "Chybí kontext klienta." });
  const ctx = { userId: user.id, role: "client" as const, clientId };
  const limit = Math.min(200, Math.max(1, Number(req.query.limit ?? 100) || 100));
  const entries = await withTenant(ctx, async (q) => {
    const rows = await q<Record<string, unknown>>(
      `SELECT id, type, amount_czk, currency, usage_event_id, assistant_id, occurred_at, metadata
         FROM financial_ledger
        WHERE client_id = $1 AND type NOT IN ('provider_cost_estimated','provider_cost_actual')
        ORDER BY occurred_at DESC LIMIT $2`,
      [clientId, limit],
    );
    return rows.map((r) => ({
      id: r.id,
      type: r.type,
      amountCzk: Number(r.amount_czk),
      currency: String(r.currency),
      usageEventId: r.usage_event_id,
      occurredAt: r.occurred_at,
    }));
  });
  res.json({ entries });
});

// Referenční importy pro stromové otestování typů (fx helpery se používají
// v ingest integraci; tady držíme veřejné API modulu pohromadě).
export const __pricingInternals = { latestFxRate, estimateAssistantVariableCost };

export { dec, decToNumber };
