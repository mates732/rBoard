/**
 * Datová vrstva cenového enginu.
 *
 * Všechny funkce berou `QueryFn` volajícího (admin tenant transakce
 * z `withTenant`, nebo owner pool při ingestu) – modul sám transakce
 * ani roli nevynucuje, to dělají routy a RLS politiky z migrace 031.
 *
 * Verzování: každá úprava komponenty/tarifu/profilu asistenta uloží
 * předchozí stav do tabulky `*_versions`. Historické události si navíc
 * nesou vlastní snapshot v `usage_events.pricing_snapshot`, takže ani
 * tyhle verze se zpětně nepřepisují.
 */

import { one, type QueryFn } from "../db";
import { dec, decToString, divDec, toCents, BASE } from "./decimal";
import {
  calculateProfile,
  convertToCzk,
  type CalcComponent,
  type FxRow,
} from "./calculate";

/* ------------------------------------------------------------------ */
/* Typy                                                                */
/* ------------------------------------------------------------------ */

export type ComponentRow = {
  id: string;
  code: string;
  name: string;
  provider: string;
  category: string;
  description: string;
  currency: string;
  pricing_unit: string;
  unit_cost: string;
  fixed_cost: string;
  fixed_interval: string;
  min_charge: string;
  min_monthly_commitment: string;
  external_ref: string;
  metadata: Record<string, unknown>;
  status: string;
  effective_from: string;
  version: number;
};

export type ComponentInput = {
  code: string;
  name: string;
  provider?: string;
  category?: string;
  description?: string;
  currency?: string;
  pricingUnit: string;
  unitCost?: number | string;
  fixedCost?: number | string;
  fixedInterval?: string;
  minCharge?: number | string;
  minMonthlyCommitment?: number | string;
  externalRef?: string;
  metadata?: Record<string, unknown>;
  status?: string;
  effectiveFrom?: string;
};

export function componentDto(r: ComponentRow) {
  return {
    id: r.id,
    code: r.code,
    name: r.name,
    provider: r.provider,
    category: r.category,
    description: r.description,
    currency: r.currency,
    pricingUnit: r.pricing_unit,
    unitCost: Number(r.unit_cost),
    fixedCost: Number(r.fixed_cost),
    fixedInterval: r.fixed_interval,
    minCharge: Number(r.min_charge),
    minMonthlyCommitment: Number(r.min_monthly_commitment),
    externalRef: r.external_ref,
    metadata: r.metadata ?? {},
    status: r.status,
    effectiveFrom: r.effective_from,
    version: r.version,
  };
}

function toCalcComponent(r: ComponentRow): CalcComponent {
  return {
    id: r.id,
    code: r.code,
    name: r.name,
    currency: r.currency,
    pricingUnit: r.pricing_unit,
    unitCost: String(r.unit_cost),
    fixedCost: String(r.fixed_cost),
    fixedInterval: r.fixed_interval,
    minCharge: String(r.min_charge),
    minMonthlyCommitment: String(r.min_monthly_commitment),
  };
}

/* ------------------------------------------------------------------ */
/* Komponenty                                                          */
/* ------------------------------------------------------------------ */

const COMPONENT_COLS = `id, code, name, provider, category, description, currency,
  pricing_unit, unit_cost, fixed_cost, fixed_interval, min_charge,
  min_monthly_commitment, external_ref, metadata, status, effective_from, version`;

export async function listComponents(
  q: QueryFn,
  filter: { status?: string; query?: string } = {},
): Promise<ComponentRow[]> {
  const rows = await q<ComponentRow>(
    `SELECT ${COMPONENT_COLS} FROM cost_components
      WHERE ($1::text IS NULL OR status = $1)
        AND ($2::text IS NULL OR name ILIKE '%' || $2 || '%' OR code ILIKE '%' || $2 || '%' OR provider ILIKE '%' || $2 || '%')
      ORDER BY provider, name`,
    [filter.status ?? null, filter.query ?? null],
  );
  return rows;
}

export async function getComponent(q: QueryFn, id: string): Promise<ComponentRow | null> {
  return one<ComponentRow>(q, `SELECT ${COMPONENT_COLS} FROM cost_components WHERE id = $1`, [id]);
}

export async function createComponent(
  q: QueryFn,
  userId: string | null,
  input: ComponentInput,
): Promise<ComponentRow> {
  const rows = await q<ComponentRow>(
    `INSERT INTO cost_components
       (code, name, provider, category, description, currency, pricing_unit, unit_cost,
        fixed_cost, fixed_interval, min_charge, min_monthly_commitment, external_ref,
        metadata, status, effective_from, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,COALESCE($16::date, current_date),$17)
     RETURNING ${COMPONENT_COLS}`,
    [
      input.code,
      input.name,
      input.provider ?? "",
      input.category ?? "",
      input.description ?? "",
      input.currency ?? "CZK",
      input.pricingUnit,
      String(input.unitCost ?? 0),
      String(input.fixedCost ?? 0),
      input.fixedInterval ?? "month",
      String(input.minCharge ?? 0),
      String(input.minMonthlyCommitment ?? 0),
      input.externalRef ?? "",
      JSON.stringify(input.metadata ?? {}),
      input.status ?? "active",
      input.effectiveFrom ?? null,
      userId,
    ],
  );
  const created = rows[0];
  await q(
    `INSERT INTO cost_component_versions (component_id, version, snapshot, created_by)
     VALUES ($1, 1, $2, $3)`,
    [created.id, JSON.stringify(componentDto(created)), userId],
  );
  return created;
}

export async function updateComponent(
  q: QueryFn,
  userId: string | null,
  id: string,
  patch: Partial<ComponentInput>,
): Promise<ComponentRow | null> {
  const current = await getComponent(q, id);
  if (!current) return null;
  await q(
    `INSERT INTO cost_component_versions (component_id, version, snapshot, created_by)
     VALUES ($1, $2, $3, $4) ON CONFLICT (component_id, version) DO NOTHING`,
    [id, current.version, JSON.stringify(componentDto(current)), userId],
  );
  const rows = await q<ComponentRow>(
    `UPDATE cost_components SET
       name = COALESCE($2, name),
       provider = COALESCE($3, provider),
       category = COALESCE($4, category),
       description = COALESCE($5, description),
       currency = COALESCE($6, currency),
       pricing_unit = COALESCE($7, pricing_unit),
       unit_cost = COALESCE($8, unit_cost),
       fixed_cost = COALESCE($9, fixed_cost),
       fixed_interval = COALESCE($10, fixed_interval),
       min_charge = COALESCE($11, min_charge),
       min_monthly_commitment = COALESCE($12, min_monthly_commitment),
       external_ref = COALESCE($13, external_ref),
       metadata = COALESCE($14, metadata),
       status = COALESCE($15, status),
       effective_from = COALESCE($16, effective_from),
       version = version + 1,
       updated_at = now()
     WHERE id = $1
     RETURNING ${COMPONENT_COLS}`,
    [
      id,
      patch.name ?? null,
      patch.provider ?? null,
      patch.category ?? null,
      patch.description ?? null,
      patch.currency ?? null,
      patch.pricingUnit ?? null,
      patch.unitCost === undefined ? null : String(patch.unitCost),
      patch.fixedCost === undefined ? null : String(patch.fixedCost),
      patch.fixedInterval ?? null,
      patch.minCharge === undefined ? null : String(patch.minCharge),
      patch.minMonthlyCommitment === undefined ? null : String(patch.minMonthlyCommitment),
      patch.externalRef ?? null,
      patch.metadata === undefined ? null : JSON.stringify(patch.metadata),
      patch.status ?? null,
      patch.effectiveFrom ?? null,
    ],
  );
  return rows[0] ?? null;
}

export async function duplicateComponent(
  q: QueryFn,
  userId: string | null,
  id: string,
): Promise<ComponentRow | null> {
  const source = await getComponent(q, id);
  if (!source) return null;
  let code = `${source.code}-copy`;
  for (let attempt = 2; attempt < 50; attempt += 1) {
    const existing = await one(q, `SELECT id FROM cost_components WHERE code = $1`, [code]);
    if (!existing) break;
    code = `${source.code}-copy-${attempt}`;
  }
  return createComponent(q, userId, {
    ...componentDto(source),
    code,
    name: `${source.name} (kopie)`,
    status: "inactive",
  });
}

/* ------------------------------------------------------------------ */
/* Provider profily                                                    */
/* ------------------------------------------------------------------ */

export async function listProviderProfiles(q: QueryFn) {
  const profiles = await q<{
    id: string; provider: string; name: string; description: string; currency: string;
    status: string; version: number; component_count: number;
  }>(
    `SELECT p.id, p.provider, p.name, p.description, p.currency, p.status, p.version,
            count(pc.component_id)::int AS component_count
       FROM provider_profiles p
       LEFT JOIN provider_profile_components pc ON pc.profile_id = p.id AND pc.enabled
      GROUP BY p.id ORDER BY p.provider, p.name`,
  );
  return profiles;
}

export async function createProviderProfile(
  q: QueryFn,
  userId: string | null,
  input: { provider: string; name: string; description?: string; currency?: string },
) {
  const rows = await q(
    `INSERT INTO provider_profiles (provider, name, description, currency, created_by)
     VALUES ($1,$2,$3,$4,$5) RETURNING id, provider, name, description, currency, status, version`,
    [input.provider, input.name, input.description ?? "", input.currency ?? "CZK", userId],
  );
  return rows[0];
}

export async function setProviderProfileComponents(
  q: QueryFn,
  profileId: string,
  componentIds: string[],
): Promise<void> {
  await q(`DELETE FROM provider_profile_components WHERE profile_id = $1`, [profileId]);
  for (const [index, componentId] of componentIds.entries()) {
    await q(
      `INSERT INTO provider_profile_components (profile_id, component_id, sort_order)
       VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
      [profileId, componentId, index],
    );
  }
  await q(`UPDATE provider_profiles SET version = version + 1, updated_at = now() WHERE id = $1`, [profileId]);
}

/* ------------------------------------------------------------------ */
/* Nákladové profily asistentů                                         */
/* ------------------------------------------------------------------ */

export type AssistantProfileLineInput = {
  componentId: string;
  enabled?: boolean;
  conditionDimension?: string;
  quantityAssumption?: number | string | null;
  notes?: string;
};

export async function getAssistantProfile(q: QueryFn, assistantId: string) {
  const profile = await one<{
    id: string; assistant_id: string; allocation_method: string;
    allocation_percent: string | null; status: string; version: number;
  }>(
    q,
    `SELECT id, assistant_id, allocation_method, allocation_percent, status, version
       FROM assistant_cost_profiles WHERE assistant_id = $1`,
    [assistantId],
  );
  if (!profile) return null;
  const lines = await q<Record<string, unknown>>(
    `SELECT l.id, l.component_id, l.enabled, l.condition_dimension, l.quantity_assumption, l.notes,
            c.code, c.name, c.currency, c.pricing_unit, c.unit_cost, c.fixed_cost, c.fixed_interval, c.status AS component_status
       FROM assistant_cost_profile_lines l
       JOIN cost_components c ON c.id = l.component_id
      WHERE l.profile_id = $1 ORDER BY c.provider, c.name`,
    [profile.id],
  );
  return { profile, lines };
}

export async function saveAssistantProfile(
  q: QueryFn,
  userId: string | null,
  assistantId: string,
  input: {
    allocationMethod?: string;
    allocationPercent?: number | string | null;
    status?: string;
    lines: AssistantProfileLineInput[];
  },
) {
  const existing = await one<{ id: string; version: number }>(
    q,
    `SELECT id, version FROM assistant_cost_profiles WHERE assistant_id = $1`,
    [assistantId],
  );

  let profileId: string;
  let nextVersion: number;
  if (existing) {
    const previous = await getAssistantProfile(q, assistantId);
    await q(
      `INSERT INTO assistant_cost_profile_versions (profile_id, version, snapshot, created_by)
       VALUES ($1,$2,$3,$4)`,
      [existing.id, existing.version, JSON.stringify(previous), userId],
    );
    profileId = existing.id;
    nextVersion = existing.version + 1;
    await q(
      `UPDATE assistant_cost_profiles
          SET allocation_method = $2, allocation_percent = $3, status = $4,
              version = $5, updated_at = now()
        WHERE id = $1`,
      [
        profileId,
        input.allocationMethod ?? "none",
        input.allocationPercent === undefined || input.allocationPercent === null
          ? null
          : String(input.allocationPercent),
        input.status ?? "active",
        nextVersion,
      ],
    );
    await q(`DELETE FROM assistant_cost_profile_lines WHERE profile_id = $1`, [profileId]);
  } else {
    const rows = await q<{ id: string }>(
      `INSERT INTO assistant_cost_profiles (assistant_id, allocation_method, allocation_percent, status, created_by)
       VALUES ($1,$2,$3,$4,$5) RETURNING id`,
      [
        assistantId,
        input.allocationMethod ?? "none",
        input.allocationPercent === undefined || input.allocationPercent === null
          ? null
          : String(input.allocationPercent),
        input.status ?? "active",
        userId,
      ],
    );
    profileId = rows[0].id;
    nextVersion = 1;
  }

  for (const line of input.lines) {
    await q(
      `INSERT INTO assistant_cost_profile_lines
         (profile_id, component_id, enabled, condition_dimension, quantity_assumption, notes)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [
        profileId,
        line.componentId,
        line.enabled ?? true,
        line.conditionDimension ?? "",
        line.quantityAssumption === undefined || line.quantityAssumption === null
          ? null
          : String(line.quantityAssumption),
        line.notes ?? "",
      ],
    );
  }
  return getAssistantProfile(q, assistantId);
}

/**
 * Odhad variabilních nákladů události podle profilu asistenta.
 * `quantitiesByUnit` mapuje pricing_unit komponenty na množství
 * (např. minute/second/call pro hovor). Fixní měsíční náklady se do
 * odhadu události nezahrnují – patří do měsíční ekonomiky kalkulačky.
 */
export async function estimateAssistantVariableCost(
  q: QueryFn,
  assistantId: string,
  quantitiesByUnit: Record<string, string>,
  onDate: string,
): Promise<{
  profileId: string | null;
  profileVersion: number | null;
  totalCzkCents: number;
  lines: {
    componentId: string; code: string; unit: string; quantity: string;
    nativeAmount: string; currency: string; czkCents: number;
  }[];
  errors: string[];
  /** Kód výchozího předpokladu, když asistent nemá vlastní aktivní profil. */
  assumption: string | null;
}> {
  const resolved = await getAssistantProfile(q, assistantId);
  if (!resolved || resolved.profile.status !== "active") {
    const minuteQty = quantitiesByUnit.minute ?? "0";
    if (dec(minuteQty) > 0n) {
      const seeded = await one<ComponentRow>(
        q,
        `SELECT * FROM cost_components WHERE code = 'vapi-voice-default' AND status = 'active' LIMIT 1`,
      ).catch(() => null);
      const fx = await fxRowsForDate(q, onDate);
      const fallback: CalcComponent = seeded
        ? toCalcComponent(seeded)
        : {
            id: "vapi-voice-default",
            code: "vapi-voice-default", name: "Výchozí odhad hlasu", currency: "USD",
            pricingUnit: "minute", unitCost: "0.10", fixedCost: "0", fixedInterval: "none",
            minCharge: "0", minMonthlyCommitment: "0",
          };
      const result = calculateProfile({
        lines: [{ component: fallback, quantity: minuteQty }],
        fx,
      });
      const line = result.lines.find((l) => l.included);
      return {
        profileId: null,
        profileVersion: null,
        totalCzkCents: result.variableCzkCents,
        lines: line
          ? [{
              componentId: seeded?.id ?? "vapi-voice-default",
              code: fallback.code,
              unit: "minute",
              quantity: line.quantity,
              nativeAmount: decToString(dec(line.nativeVariable)),
              currency: fallback.currency,
              czkCents: line.variableCzkCents,
            }]
          : [],
        errors: result.errors,
        assumption: seeded ? "component:vapi-voice-default" : "default_0.10_usd_per_minute",
      };
    }
    return { profileId: resolved?.profile.id ?? null, profileVersion: resolved?.profile.version ?? null, totalCzkCents: 0, lines: [], errors: [], assumption: null };
  }
  const fx = await fxRowsForDate(q, onDate);
  const calcLines = resolved.lines
    .filter((l) => l.enabled === true)
    .map((l) => ({
      component: toCalcComponent({ ...(l as unknown as ComponentRow), id: String(l.component_id) }),
      quantity: quantitiesByUnit[String(l.pricing_unit)] ?? "0",
      enabled: true,
    }));
  const result = calculateProfile({ lines: calcLines, fx });
  return {
    profileId: resolved.profile.id,
    profileVersion: resolved.profile.version,
    totalCzkCents: result.variableCzkCents,
    lines: result.lines
      .filter((l) => l.included)
      .map((l) => {
        const source = calcLines.find((c) => c.component.id === l.componentId)!;
        return {
          componentId: l.componentId,
          code: l.code,
          unit: source.component.pricingUnit,
          quantity: l.quantity,
          nativeAmount: decToString(dec(l.nativeVariable)),
          currency: source.component.currency,
          czkCents: l.variableCzkCents,
        };
      }),
    errors: result.errors,
    assumption: null,
  };
}

/* ------------------------------------------------------------------ */
/* Tarify                                                              */
/* ------------------------------------------------------------------ */

export type TariffInput = {
  code: string;
  name: string;
  description?: string;
  commercialModel?: string;
  currency?: string;
  status?: string;
  monthlyFee?: number | string;
  setupFee?: number | string;
  includedAssistants?: number;
  extraAssistantFee?: number | string;
  billingFrequency?: string;
  minDurationMonths?: number;
  validFrom?: string | null;
  validTo?: string | null;
  metadata?: Record<string, unknown>;
  overageEnabled?: boolean;
  hardLimitEnabled?: boolean;
  spendingLimitCzk?: number | string | null;
};

export type TariffLineInput = {
  dimension: string;
  unit: string;
  includedQuantity?: number | string;
  overageUnitPrice?: number | string;
  currency?: string | null;
  overageEnabled?: boolean | null;
  hardLimitQuantity?: number | string | null;
};

export function tariffSnapshot(
  tariff: Record<string, unknown>,
  lines: Record<string, unknown>[],
): Record<string, unknown> {
  return { tariff, lines };
}

export async function getTariffWithLines(q: QueryFn, tariffId: string) {
  const tariff = await one<Record<string, unknown>>(
    q,
    `SELECT id, code, name, description, commercial_model, currency, status,
            monthly_fee, setup_fee, included_assistants, extra_assistant_fee,
            billing_frequency, min_duration_months, valid_from, valid_to, metadata, version,
            overage_enabled, hard_limit_enabled, spending_limit_czk
       FROM tariffs WHERE id = $1`,
    [tariffId],
  );
  if (!tariff) return null;
  const lines = await q<Record<string, unknown>>(
    `SELECT dimension, unit, included_quantity, overage_unit_price, currency,
            overage_enabled, hard_limit_quantity
       FROM tariff_lines WHERE tariff_id = $1 ORDER BY sort_order, dimension`,
    [tariffId],
  );
  return { tariff, lines };
}

export async function createTariff(
  q: QueryFn,
  userId: string | null,
  input: TariffInput & { lines?: TariffLineInput[] },
) {
  const rows = await q<{ id: string }>(
    `INSERT INTO tariffs
       (code, name, description, commercial_model, currency, status, monthly_fee, setup_fee,
        included_assistants, extra_assistant_fee, billing_frequency, min_duration_months,
        valid_from, valid_to, metadata, created_by, overage_enabled, hard_limit_enabled, spending_limit_czk)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) RETURNING id`,
    [
      input.code,
      input.name,
      input.description ?? "",
      input.commercialModel ?? "subscription",
      input.currency ?? "CZK",
      input.status ?? "draft",
      String(input.monthlyFee ?? 0),
      String(input.setupFee ?? 0),
      input.includedAssistants ?? 1,
      String(input.extraAssistantFee ?? 0),
      input.billingFrequency ?? "monthly",
      input.minDurationMonths ?? 0,
      input.validFrom ?? null,
      input.validTo ?? null,
      JSON.stringify(input.metadata ?? {}),
      userId,
      input.overageEnabled ?? true,
      input.hardLimitEnabled ?? false,
      input.spendingLimitCzk === undefined || input.spendingLimitCzk === null
        ? null
        : String(input.spendingLimitCzk),
    ],
  );
  const tariffId = rows[0].id;
  await replaceTariffLines(q, tariffId, input.lines ?? []);
  const full = await getTariffWithLines(q, tariffId);
  await q(
    `INSERT INTO tariff_versions (tariff_id, version, snapshot, created_by)
     VALUES ($1, 1, $2, $3)`,
    [tariffId, JSON.stringify(tariffSnapshot(full!.tariff, full!.lines)), userId],
  );
  return full;
}

async function replaceTariffLines(q: QueryFn, tariffId: string, lines: TariffLineInput[]) {
  await q(`DELETE FROM tariff_lines WHERE tariff_id = $1`, [tariffId]);
  for (const [i, line] of lines.entries()) {
    await q(
      `INSERT INTO tariff_lines (tariff_id, dimension, unit, included_quantity, overage_unit_price, currency, sort_order, overage_enabled, hard_limit_quantity)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        tariffId,
        line.dimension,
        line.unit,
        String(line.includedQuantity ?? 0),
        String(line.overageUnitPrice ?? 0),
        line.currency ?? null,
        i,
        line.overageEnabled ?? null,
        line.hardLimitQuantity === undefined || line.hardLimitQuantity === null
          ? null
          : String(line.hardLimitQuantity),
      ],
    );
  }
}

export async function updateTariff(
  q: QueryFn,
  userId: string | null,
  tariffId: string,
  patch: Partial<TariffInput> & { lines?: TariffLineInput[] },
) {
  const current = await getTariffWithLines(q, tariffId);
  if (!current) return null;
  const version = Number(current.tariff.version);
  await q(
    `INSERT INTO tariff_versions (tariff_id, version, snapshot, created_by)
     VALUES ($1,$2,$3,$4) ON CONFLICT (tariff_id, version) DO NOTHING`,
    [tariffId, version, JSON.stringify(tariffSnapshot(current.tariff, current.lines)), userId],
  );
  await q(
    `UPDATE tariffs SET
       name = COALESCE($2,name), description = COALESCE($3,description),
       commercial_model = COALESCE($4,commercial_model), currency = COALESCE($5,currency),
       status = COALESCE($6,status), monthly_fee = COALESCE($7,monthly_fee),
       setup_fee = COALESCE($8,setup_fee), included_assistants = COALESCE($9,included_assistants),
       extra_assistant_fee = COALESCE($10,extra_assistant_fee), billing_frequency = COALESCE($11,billing_frequency),
       min_duration_months = COALESCE($12,min_duration_months), valid_from = COALESCE($13,valid_from),
       valid_to = COALESCE($14,valid_to), metadata = COALESCE($15,metadata),
       overage_enabled = COALESCE($18,overage_enabled), hard_limit_enabled = COALESCE($19,hard_limit_enabled),
       spending_limit_czk = CASE WHEN $16 THEN $17 ELSE spending_limit_czk END,
       version = version + 1, updated_at = now()
     WHERE id = $1`,
    [
      tariffId,
      patch.name ?? null,
      patch.description ?? null,
      patch.commercialModel ?? null,
      patch.currency ?? null,
      patch.status ?? null,
      patch.monthlyFee === undefined ? null : String(patch.monthlyFee),
      patch.setupFee === undefined ? null : String(patch.setupFee),
      patch.includedAssistants ?? null,
      patch.extraAssistantFee === undefined ? null : String(patch.extraAssistantFee),
      patch.billingFrequency ?? null,
      patch.minDurationMonths ?? null,
      patch.validFrom ?? null,
      patch.validTo ?? null,
      patch.metadata === undefined ? null : JSON.stringify(patch.metadata),
      patch.spendingLimitCzk !== undefined,
      patch.spendingLimitCzk === undefined || patch.spendingLimitCzk === null
        ? null
        : String(patch.spendingLimitCzk),
      patch.overageEnabled ?? null,
      patch.hardLimitEnabled ?? null,
    ],
  );
  if (patch.lines) await replaceTariffLines(q, tariffId, patch.lines);
  return getTariffWithLines(q, tariffId);
}

/* ------------------------------------------------------------------ */
/* Dohody zákazníků                                                    */
/* ------------------------------------------------------------------ */

export async function resolveActiveAgreement(q: QueryFn, clientId: string, onDate: string) {
  return one<{
    id: string; client_id: string; tariff_id: string; tariff_version: number;
    custom_monthly_fee: string | null; discount_percent: string;
    overrides: Record<string, unknown>; spending_limit_czk: string | null;
    allowance_mode: string; min_balance_czk: string; suspension_threshold_czk: string;
    auto_recharge_amount_czk: string | null; auto_recharge_threshold_czk: string | null;
    low_balance_threshold_czk: string | null; notify_customer_on_limit: boolean;
    warning_thresholds: number[]; hybrid_assistant_caps: Record<string, Record<string, number>>; expires_at: string | null;
  }>(
    q,
    `SELECT id, client_id, tariff_id, tariff_version, custom_monthly_fee,
            discount_percent, overrides, spending_limit_czk, allowance_mode,
            min_balance_czk, suspension_threshold_czk, auto_recharge_amount_czk,
            auto_recharge_threshold_czk, low_balance_threshold_czk,
            notify_customer_on_limit, warning_thresholds,
            hybrid_assistant_caps, expires_at
       FROM customer_agreements
      WHERE client_id = $1 AND status = 'active' AND effective_from <= $2::date
        AND (expires_at IS NULL OR expires_at >= $2::date)
      ORDER BY effective_from DESC LIMIT 1`,
    [clientId, onDate],
  );
}

export type AgreementInput = {
  clientId: string;
  tariffId: string;
  effectiveFrom?: string;
  expiresAt?: string | null;
  customMonthlyFee?: number | string | null;
  discountPercent?: number | string;
  spendingLimitCzk?: number | string | null;
  overrides?: Record<string, unknown>;
  notes?: string;
  allowanceMode?: string;
  minBalanceCzk?: number | string;
  suspensionThresholdCzk?: number | string;
  autoRechargeAmountCzk?: number | string | null;
  autoRechargeThresholdCzk?: number | string | null;
  lowBalanceThresholdCzk?: number | string | null;
  notifyCustomerOnLimit?: boolean;
  warningThresholds?: number[];
  /** Hybridní stropy: { dimenze: { assistantId: množství } }. */
  hybridAssistantCaps?: Record<string, Record<string, number | string>>;
};

/**
 * Založí zákaznickou dohodu v běžící transakci volajícího.
 * Předchozí aktivní dohoda klienta se označí `expired` (historie zůstává,
 * události na ni napojené se nepřepisují), takže platí částečný unikát
 * „jedna aktivní dohoda na klienta“. `tariff_version` se kopíruje z tarifu
 * v okamžiku založení – pozdější editace tarifu dohodu tiše nepřepíše.
 * Vrací null, když klient nebo tarif neexistuje (route z toho udělá 404).
 */
export async function createAgreementTx(
  q: QueryFn,
  user: { id: string },
  input: AgreementInput,
): Promise<Record<string, unknown> | null> {
  const client = await one<{ id: string }>(q, `SELECT id FROM clients WHERE id = $1`, [input.clientId]);
  if (!client) return null;
  const tariff = await one<{ id: string; version: number }>(
    q,
    `SELECT id, version FROM tariffs WHERE id = $1`,
    [input.tariffId],
  );
  if (!tariff) return null;

  await q(
    `UPDATE customer_agreements
        SET status = 'expired', version = version + 1, updated_at = now()
      WHERE client_id = $1 AND status = 'active'`,
    [input.clientId],
  );

  const rows = await q<Record<string, unknown>>(
    `INSERT INTO customer_agreements
       (client_id, tariff_id, tariff_version, status, effective_from, expires_at,
        custom_monthly_fee, discount_percent, spending_limit_czk, overrides, notes, created_by,
         allowance_mode, min_balance_czk, suspension_threshold_czk, auto_recharge_amount_czk,
         auto_recharge_threshold_czk, low_balance_threshold_czk, notify_customer_on_limit, warning_thresholds,
        hybrid_assistant_caps)
     VALUES ($1,$2,$3,'active',COALESCE($4::date, current_date),$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
     RETURNING id, client_id, tariff_id, tariff_version, status, effective_from, expires_at,
               custom_monthly_fee, discount_percent, spending_limit_czk, overrides, notes, version,
               allowance_mode, min_balance_czk, suspension_threshold_czk, auto_recharge_amount_czk,
               auto_recharge_threshold_czk, low_balance_threshold_czk, notify_customer_on_limit, warning_thresholds,
       hybrid_assistant_caps`,
    [
      input.clientId,
      input.tariffId,
      Number(tariff.version),
      input.effectiveFrom ?? null,
      input.expiresAt ?? null,
      input.customMonthlyFee === undefined || input.customMonthlyFee === null
        ? null
        : String(input.customMonthlyFee),
      String(input.discountPercent ?? 0),
      input.spendingLimitCzk === undefined || input.spendingLimitCzk === null
        ? null
        : String(input.spendingLimitCzk),
      JSON.stringify(input.overrides ?? {}),
      input.notes ?? "",
      user.id,
      input.allowanceMode ?? "shared",
      String(input.minBalanceCzk ?? 0),
      String(input.suspensionThresholdCzk ?? 0),
      input.autoRechargeAmountCzk === undefined || input.autoRechargeAmountCzk === null
        ? null
        : String(input.autoRechargeAmountCzk),
      input.autoRechargeThresholdCzk === undefined || input.autoRechargeThresholdCzk === null
        ? null
        : String(input.autoRechargeThresholdCzk),
      input.lowBalanceThresholdCzk === undefined || input.lowBalanceThresholdCzk === null
        ? null
        : String(input.lowBalanceThresholdCzk),
      input.notifyCustomerOnLimit ?? true,
      JSON.stringify(input.warningThresholds ?? [80, 90, 100]),
      JSON.stringify(input.hybridAssistantCaps ?? {}),
    ],
  );
  return rows[0] ?? null;
}

/** Řádky tarifu z verze snapshotu dohody (historicky věrné). */
export async function tariffLinesForAgreement(
  q: QueryFn,
  agreement: { tariff_id: string; tariff_version: number },
): Promise<{ tariff: Record<string, unknown> | null; lines: Record<string, unknown>[]; fromSnapshot: boolean }> {
  const versionRow = await one<{ snapshot: { tariff: Record<string, unknown>; lines: Record<string, unknown>[] } }>(
    q,
    `SELECT snapshot FROM tariff_versions WHERE tariff_id = $1 AND version = $2`,
    [agreement.tariff_id, agreement.tariff_version],
  );
  if (versionRow) {
    return { tariff: versionRow.snapshot.tariff, lines: versionRow.snapshot.lines ?? [], fromSnapshot: true };
  }
  const current = await getTariffWithLines(q, agreement.tariff_id);
  return { tariff: current?.tariff ?? null, lines: current?.lines ?? [], fromSnapshot: false };
}

/* ------------------------------------------------------------------ */
/* FX kurzy                                                            */
/* ------------------------------------------------------------------ */

/** Všechny páry účinné k datu (poslední účinný kurz pro každý pár). */
export async function fxRowsForDate(q: QueryFn, onDate: string): Promise<FxRow[]> {
  const rows = await q<{ base_currency: string; quote_currency: string; rate: string; effective_from: string }>(
    `SELECT DISTINCT ON (base_currency, quote_currency)
            base_currency, quote_currency, rate, effective_from
       FROM fx_rates WHERE effective_from <= $1::date
      ORDER BY base_currency, quote_currency, effective_from DESC`,
    [onDate],
  );
  return rows.map((r) => ({ base: r.base_currency, quote: r.quote_currency, rate: String(r.rate) }));
}

/** Jeden kurz (přímý) k datu, nebo null. */
export async function latestFxRate(
  q: QueryFn,
  base: string,
  quote: string,
  onDate: string,
): Promise<{ rate: string; effectiveFrom: string } | null> {
  return one<{ rate: string; effective_from: string }>(
    q,
    `SELECT rate::text AS rate, effective_from::text AS effective_from
       FROM fx_rates
      WHERE base_currency = $1 AND quote_currency = $2 AND effective_from <= $3::date
      ORDER BY effective_from DESC LIMIT 1`,
    [base.toUpperCase(), quote.toUpperCase(), onDate],
  ).then((r) => (r ? { rate: String(r.rate), effectiveFrom: r.effective_from } : null));
}

/**
 * Převod částky v cizí měně na CZK haléře přes kurz k datu.
 * Vrací null, když kurz chybí – odhad se pak nesmí vydávat za přesný.
 */
export async function convertAmountToCzkCents(
  q: QueryFn,
  amountNative: number | string,
  fromCurrency: string,
  onDate: string,
): Promise<{ cents: number; rate: string; base: string; quote: string } | null> {
  const from = fromCurrency.toUpperCase();
  const amount = dec(amountNative);
  if (from === "CZK") return { cents: toCents(amount), rate: "1", base: "CZK", quote: "CZK" };
  const fx = await fxRowsForDate(q, onDate);
  const converted = convertToCzk(amount, from, fx);
  if (converted === null) return null;
  const direct = fx.find((r) => r.base === from && r.quote === "CZK");
  let rate = BASE;
  if (direct) {
    rate = dec(direct.rate);
  } else {
    const inverse = fx.find((r) => r.base === "CZK" && r.quote === from);
    if (!inverse || dec(inverse.rate) === 0n) return null;
    rate = divDec(BASE, dec(inverse.rate));
  }
  return {
    cents: toCents(converted),
    rate: decToString(rate),
    base: from,
    quote: "CZK",
  };
}

/** Hybridní strop asistenta pro dimenzi z dohody, nebo null. */
export function hybridCapFor(
  agreement: { allowance_mode?: string; hybrid_assistant_caps?: Record<string, Record<string, number>> } | null | undefined,
  dimension: string,
  assistantId: string,
): number | null {
  if (!agreement || agreement.allowance_mode !== "hybrid") return null;
  const raw = agreement.hybrid_assistant_caps?.[dimension]?.[assistantId];
  if (raw === undefined || raw === null) return null;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : null;
}
