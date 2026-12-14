/**
 * Čistá kalkulačka cenového enginu.
 *
 * Nezná databázi ani Express – vstupy jsou už vyřešené komponenty, měny
 * a kurzy. Díky tomu jde celou ekonomiku (komponenty → náklad profilu →
 * tarif → marže) testovat deterministicky bez sítě a bez DB.
 *
 * Pravidla:
 *   * Každá komponenta má vlastní měnu a jednotku; převod do CZK jde přes
 *     explicitní kurz (přímý, nebo převrácený). Chybějící kurz je chyba
 *     ve výsledku (`missing_fx`), nikdy tichý odhad.
 *   * Fixní náklady se normalizují na měsíc podle intervalu; jednorázové
 *     náklady jdou zvlášť a do měsíčního totalu nepatří.
 *   * Podmíněná komponenta se počítá jen při splněné podmínce dimenze
 *     nebo kladném množství – nepoužívaná služba nic nepřidává.
 *   * Sdílené náklady se alokují jednou, podle zvolené metody.
 */

import {
  BASE,
  dec,
  divDec,
  fromCents,
  mulDec,
  sumDec,
  toCents,
  type Dec,
} from "./decimal";

export type FxRow = { base: string; quote: string; rate: string };

export type CalcComponent = {
  id: string;
  code: string;
  name: string;
  currency: string;
  pricingUnit: string;
  unitCost: string;
  fixedCost: string;
  fixedInterval: string;
  minCharge: string;
  minMonthlyCommitment: string;
};

export type CalcLineInput = {
  component: CalcComponent;
  /** Množství ve sjednané jednotce komponenty (za období). */
  quantity: number | string;
  enabled?: boolean;
  conditionDimension?: string;
};

export type AllocationInput = {
  method: string;
  /** Sdílený nákladový pool v CZK za období. */
  sharedPoolCzk?: number | string;
  /** Procentní podíl (metoda percentage). */
  percent?: number | string | null;
  /** Vlastní množství (per_minute / per_event / revenue_weighted). */
  ownQuantity?: number | string;
  /** Celkové množství přes všechny subjekty. */
  totalQuantity?: number | string;
};

export type CalcLineResult = {
  componentId: string;
  code: string;
  conditional: boolean;
  included: boolean;
  quantity: string;
  nativeVariable: string;
  variableCzkCents: number;
  fixedMonthlyCzkCents: number;
  commitmentTopUpCzkCents: number;
  oneTimeCzkCents: number;
  monthlyCzkCents: number;
};

/** Kurz from→CZK jako škálovaná hodnota; null, když chybí v obou směrech. */
export function rateToCzk(fromCurrency: string, fx: FxRow[]): Dec | null {
  const from = fromCurrency.toUpperCase();
  if (from === "CZK") return BASE;
  const direct = fx.find((r) => r.base.toUpperCase() === from && r.quote.toUpperCase() === "CZK");
  if (direct) return dec(direct.rate);
  const inverse = fx.find((r) => r.base.toUpperCase() === "CZK" && r.quote.toUpperCase() === from);
  if (inverse) {
    const rate = dec(inverse.rate);
    if (rate === 0n) return null;
    return divDec(BASE, rate);
  }
  return null;
}

export function convertToCzk(scaledNative: Dec, fromCurrency: string, fx: FxRow[]): Dec | null {
  const rate = rateToCzk(fromCurrency, fx);
  if (rate === null) return null;
  return mulDec(scaledNative, rate);
}

/** Měsíční normalizace fixního nákladu podle intervalu. */
export function fixedMonthlyCzk(fixedNative: Dec, interval: string): Dec {
  switch (interval) {
    case "year":
      return divDec(fixedNative, dec(12));
    case "day":
      return mulDec(fixedNative, dec(30));
    case "month":
    case "none":
    case "one_time":
    default:
      return interval === "month" ? fixedNative : 0n;
  }
}

export function calculateProfile(input: {
  lines: CalcLineInput[];
  fx: FxRow[];
  conditions?: Record<string, boolean>;
  allocation?: AllocationInput;
}): {
  lines: CalcLineResult[];
  variableCzkCents: number;
  fixedMonthlyCzkCents: number;
  conditionalCzkCents: number;
  oneTimeCzkCents: number;
  commitmentTopUpCzkCents: number;
  allocatedCzkCents: number;
  totalMonthlyCzkCents: number;
  errors: string[];
} {
  const errors: string[] = [];
  const lines: CalcLineResult[] = [];

  for (const line of input.lines) {
    const c = line.component;
    const dimension = line.conditionDimension ?? "";
    const quantity = dec(line.quantity);
    const conditional = dimension !== "";
    const included =
      line.enabled !== false &&
      (!conditional || input.conditions?.[dimension] === true || quantity > 0n);

    if (!included) {
      lines.push({
        componentId: c.id,
        code: c.code,
        conditional,
        included: false,
        quantity: "0",
        nativeVariable: "0",
        variableCzkCents: 0,
        fixedMonthlyCzkCents: 0,
        commitmentTopUpCzkCents: 0,
        oneTimeCzkCents: 0,
        monthlyCzkCents: 0,
      });
      continue;
    }

    let variableNative = mulDec(dec(c.unitCost), quantity);
    const minCharge = dec(c.minCharge);
    if (variableNative > 0n && minCharge > variableNative) variableNative = minCharge;

    const fixedMonthlyNative =
      c.fixedInterval === "one_time" ? 0n : fixedMonthlyCzk(dec(c.fixedCost), c.fixedInterval);
    const oneTimeNative = c.fixedInterval === "one_time" ? dec(c.fixedCost) : 0n;

    const convert = (scaled: Dec): Dec => {
      if (scaled === 0n) return 0n;
      const converted = convertToCzk(scaled, c.currency, input.fx);
      if (converted === null) {
        errors.push(`missing_fx:${c.code}:${c.currency}->CZK`);
        return 0n;
      }
      return converted;
    };

    const variableCzk = convert(variableNative);
    const fixedCzk = convert(fixedMonthlyNative);
    const oneTimeCzk = convert(oneTimeNative);

    let topUpCzk = 0n;
    const commitment = dec(c.minMonthlyCommitment);
    if (commitment > 0n && (variableCzk > 0n || fixedCzk > 0n)) {
      const commitmentCzk = convert(commitment);
      const monthly = variableCzk + fixedCzk;
      if (commitmentCzk > monthly) topUpCzk = commitmentCzk - monthly;
    }

    const monthlyCzk = variableCzk + fixedCzk + topUpCzk;
    lines.push({
      componentId: c.id,
      code: c.code,
      conditional,
      included: true,
      quantity: String(line.quantity),
      nativeVariable: variableNative.toString(),
      variableCzkCents: toCents(variableCzk),
      fixedMonthlyCzkCents: toCents(fixedCzk),
      commitmentTopUpCzkCents: toCents(topUpCzk),
      oneTimeCzkCents: toCents(oneTimeCzk),
      monthlyCzkCents: toCents(monthlyCzk),
    });
  }

  const includedLines = lines.filter((l) => l.included);
  const variableCzkCents = includedLines.reduce((s, l) => s + l.variableCzkCents, 0);
  const fixedMonthlyCzkCents = includedLines.reduce((s, l) => s + l.fixedMonthlyCzkCents, 0);
  const conditionalCzkCents = includedLines
    .filter((l) => l.conditional)
    .reduce((s, l) => s + l.monthlyCzkCents, 0);
  const oneTimeCzkCents = includedLines.reduce((s, l) => s + l.oneTimeCzkCents, 0);
  const commitmentTopUpCzkCents = includedLines.reduce((s, l) => s + l.commitmentTopUpCzkCents, 0);
  const allocatedCzkCents = calculateAllocation(input.allocation);

  return {
    lines,
    variableCzkCents,
    fixedMonthlyCzkCents,
    conditionalCzkCents,
    oneTimeCzkCents,
    commitmentTopUpCzkCents,
    allocatedCzkCents,
    totalMonthlyCzkCents:
      variableCzkCents + fixedMonthlyCzkCents + commitmentTopUpCzkCents + allocatedCzkCents,
    errors,
  };
}

/** Alokace sdíleného nákladového poolu na jeden subjekt (CZK haléře). */
export function calculateAllocation(allocation: AllocationInput | undefined): number {
  if (!allocation || allocation.method === "none") return 0;
  const pool = dec(allocation.sharedPoolCzk ?? 0);
  if (pool <= 0n) return 0;
  switch (allocation.method) {
    case "manual":
      return toCents(pool);
    case "percentage": {
      const pct = dec(allocation.percent ?? 0);
      return toCents(divDec(mulDec(pool, pct), dec(100)));
    }
    case "equal_per_customer":
    case "equal_per_assistant":
    case "per_minute":
    case "per_event":
    case "revenue_weighted": {
      const own = dec(allocation.ownQuantity ?? 0);
      const total = dec(allocation.totalQuantity ?? 0);
      if (total <= 0n || own <= 0n) return 0;
      return toCents(mulDec(pool, divDec(own, total)));
    }
    default:
      return 0;
  }
}

/* ------------------------------------------------------------------ */
/* Tržby tarifu a ekonomika                                            */
/* ------------------------------------------------------------------ */

export type TariffLineEconomics = {
  dimension: string;
  includedQuantity: string;
  usedQuantity: string;
  billableQuantity: string;
  unitPriceCzk: string;
  overageCzkCents: number;
};

export function calculateTariffRevenue(input: {
  /** Měsíční paušál v CZK (0 u pay-as-you-go/prepaid dle konfigurace). */
  monthlyFeeCzk: number | string;
  lines: {
    dimension: string;
    includedQuantity: number | string;
    /** Cena nad limit v CZK za jednotku. */
    unitPriceCzk: number | string;
    usedQuantity: number | string;
  }[];
  assistantsCount: number;
  includedAssistants: number;
  extraAssistantFeeCzk: number | string;
  discountPercent?: number | string;
}): {
  feeCzkCents: number;
  overageCzkCents: number;
  extraAssistantsCzkCents: number;
  discountCzkCents: number;
  totalCzkCents: number;
  lines: TariffLineEconomics[];
} {
  const outLines: TariffLineEconomics[] = input.lines.map((line) => {
    const included = dec(line.includedQuantity);
    const used = dec(line.usedQuantity);
    const billable = used > included ? used - included : 0n;
    const overage = mulDec(billable, dec(line.unitPriceCzk));
    return {
      dimension: line.dimension,
      includedQuantity: line.includedQuantity.toString(),
      usedQuantity: line.usedQuantity.toString(),
      billableQuantity: billable.toString(),
      unitPriceCzk: String(line.unitPriceCzk),
      overageCzkCents: toCents(overage),
    };
  });

  const feeCents = toCents(dec(input.monthlyFeeCzk));
  const overageCents = outLines.reduce((s, l) => s + l.overageCzkCents, 0);
  const extraCount = Math.max(0, Math.floor(input.assistantsCount) - Math.max(0, Math.floor(input.includedAssistants)));
  const extraCents = toCents(mulDec(dec(input.extraAssistantFeeCzk), dec(extraCount)));
  const gross = feeCents + overageCents + extraCents;
  const discountPct = dec(input.discountPercent ?? 0);
  const discountCents =
    discountPct > 0n ? toCents(divDec(mulDec(fromCents(gross), discountPct), dec(100))) : 0;

  return {
    feeCzkCents: feeCents,
    overageCzkCents: overageCents,
    extraAssistantsCzkCents: extraCents,
    discountCzkCents: discountCents,
    totalCzkCents: Math.max(0, gross - discountCents),
    lines: outLines,
  };
}

/* ------------------------------------------------------------------ */
/* Cenové strategie: markup ≠ marže                                    */
/* ------------------------------------------------------------------ */

/** Cost-plus: cena = náklad × (1 + markup %). */
export function costPlusPriceCents(totalCostCents: number, markupPercent: number | string): number {
  const cost = fromCents(totalCostCents);
  const factor = dec(1) + divDec(dec(markupPercent), dec(100));
  return toCents(mulDec(cost, factor));
}

/** Cílová hrubá marže: cena = náklad / (1 − marže %). Marže ≥ 100 % → null. */
export function targetMarginPriceCents(totalCostCents: number, marginPercent: number | string): number | null {
  const margin = dec(marginPercent);
  if (margin >= dec(100)) return null;
  if (margin <= 0n) return totalCostCents;
  const cost = fromCents(totalCostCents);
  const denominator = divDec(dec(100) - margin, dec(100));
  return toCents(divDec(cost, denominator));
}

/** Hrubá marže z ceny a nákladu v % ((cena−náklad)/cena×100). */
export function marginPercentFromPrice(priceCents: number, costCents: number): number {
  if (priceCents <= 0) return 0;
  const result = divDec(
    mulDec(fromCents(priceCents - costCents), dec(100)),
    fromCents(priceCents),
  );
  return Number(result) / 1e8;
}

/** Markup z ceny a nákladu v % ((cena−náklad)/náklad×100). */
export function markupPercentFromPrice(priceCents: number, costCents: number): number {
  if (costCents <= 0) return 0;
  const result = divDec(mulDec(fromCents(priceCents - costCents), dec(100)), fromCents(costCents));
  return Number(result) / 1e8;
}

/**
 * Bod zvratu v jednotkách: kolik jednotek je třeba prodat, aby tržba
 * pokryla fixní náklad. Jednotková marže = cena − variabilní náklad/jednotku.
 * Nezáporná jednotková marže → null (nelze dosáhnout).
 */
export function breakEvenUnits(input: {
  fixedMonthlyCzkCents: number;
  unitPriceCzkCents: number;
  unitVariableCostCzkCents: number;
}): number | null {
  const unitMargin = input.unitPriceCzkCents - input.unitVariableCostCzkCents;
  if (unitMargin <= 0) return null;
  if (input.fixedMonthlyCzkCents <= 0) return 0;
  return Math.ceil(input.fixedMonthlyCzkCents / unitMargin);
}

export { sumDec };
