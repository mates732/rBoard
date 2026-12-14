/**
 * Přesná decimální aritmetika pro cenový engine (BigInt, škála 1e8).
 *
 * Finanční výpočty v multiple měnách nesmí používat float: 0.1 + 0.2 != 0.3
 * a u tisíců událostí by chyba rostla. Všechny hodnoty (ceny, sazby, množství)
 * se drží jako celočíselný BigInt ve škále 1e8 a zaokrouhluje se half-up
 * stejně jako `numeric` v PostgreSQL. Výstupem pro UI/API je buď řetězec
 * s přesnou desetinnou hodnotou, nebo celé haléře (CZK cents).
 */

const SCALE_DIGITS = 8;
export const BASE = 10n ** BigInt(SCALE_DIGITS);

export type Dec = bigint;

/** Parsuje číslo/řetězec na škálovanou hodnotu (1e8), half-up na 8 míst. */
export function dec(value: number | string | null | undefined): Dec {
  if (value === null || value === undefined || value === "") return 0n;
  const raw = typeof value === "number" ? String(value) : String(value).trim().replace(",", ".");
  const match = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))$/.exec(raw);
  if (!match) return 0n;
  const sign = match[1] === "-" ? -1n : 1n;
  const intPart = BigInt(match[2] ?? "0");
  const frac = match[3] ?? match[4] ?? "";
  let fracScaled = BigInt((frac + "00000000").slice(0, SCALE_DIGITS) || "0");
  // 9. a další číslice: první >= 5 zaokrouhluje nahoru (half-up na velikosti).
  if (frac.length > SCALE_DIGITS && frac[SCALE_DIGITS] >= "5") fracScaled += 1n;
  let units = intPart * BASE + fracScaled;
  if (fracScaled >= BASE) {
    // Přetečení zlomku (např. ,999999995) přeneseme do celé části.
    units = (intPart + 1n) * BASE + (fracScaled - BASE);
  }
  return sign * units;
}

function divRoundHalfUp(numerator: bigint, denominator: bigint): bigint {
  if (denominator === 0n) throw new Error("Dělení nulou v cenové kalkulaci.");
  const sign = numerator < 0n !== denominator < 0n ? -1n : 1n;
  const n = numerator < 0n ? -numerator : numerator;
  const d = denominator < 0n ? -denominator : denominator;
  return sign * ((n + d / 2n) / d);
}

/** Součin dvou škálovaných hodnot (výsledek opět ve škále 1e8). */
export function mulDec(a: Dec, b: Dec): Dec {
  return divRoundHalfUp(a * b, BASE);
}

/** Podíl dvou škálovaných hodnot (výsledek opět ve škále 1e8). */
export function divDec(a: Dec, b: Dec): Dec {
  return divRoundHalfUp(a * BASE, b);
}

/** Převod škálované CZK hodnoty na celé haléře (half-up). */
export function toCents(scaled: Dec): number {
  return Number(divRoundHalfUp(scaled, 10n ** BigInt(SCALE_DIGITS - 2)));
}

/** Haléře zpět na škálovanou hodnotu. */
export function fromCents(cents: number): Dec {
  return BigInt(Math.round(cents)) * 10n ** BigInt(SCALE_DIGITS - 2);
}

/** Lidský řetězec bez zbytečných nul, např. "13.54", "2.2", "0". */
export function decToString(scaled: Dec): string {
  const neg = scaled < 0n;
  const abs = neg ? -scaled : scaled;
  const intPart = abs / BASE;
  const frac = (abs % BASE).toString().padStart(SCALE_DIGITS, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${intPart.toString()}${frac ? `.${frac}` : ""}`;
}

/** Pro JSON/UI: číslo (hodí se pro rozumné peněžní rozsahy). */
export function decToNumber(scaled: Dec): number {
  return Number(decToString(scaled));
}

/** Součet pole škálovaných hodnot. */
export function sumDec(values: Dec[]): Dec {
  return values.reduce((acc, v) => acc + v, 0n);
}

/** Procento (např. 12.5 = 12,5 %) krát základ. */
export function percentOf(base: Dec, percent: number | string): Dec {
  return divRoundHalfUp(base * dec(percent), 100n * BASE);
}
