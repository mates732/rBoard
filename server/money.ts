/**
 * Peníze bez plovoucí čárky.
 *
 * Všechny částky se v rozpočtové logice počítají v celých haléřích (integer).
 * Důvod: `0.1 + 0.2 !== 0.3` v IEEE 754 a u tisíce událostí se chyba nasčítá
 * tak, že „zbývá 0,01 Kč“ nebo se rozpočet přečerpá o haléř.
 *
 * Pravidla:
 *  - jednotková cena a sazba mají 4 desetinná místa (numeric(12,4)),
 *  - množství má 3 desetinná místa (numeric(14,3)),
 *  - výsledná částka má 2 desetinná místa a zaokrouhluje se half-up
 *    (0,005 → 0,01), tedy stejně, jak se chová `numeric` v PostgreSQL při
 *    převodu na numeric(12,2) – komerční zaokrouhlování, ne bankovní.
 */
const QUANTITY_SCALE = 1_000; // 3 desetinná místa
const RATE_SCALE = 10_000; // 4 desetinná místa
const CENTS = 100;

/** Zaokrouhlení kladného zlomku half-up, čistě celočíselně. */
function divRoundHalfUp(numerator: number, denominator: number): number {
  if (denominator <= 0) throw new Error("Neplatný dělitel při výpočtu částky.");
  const sign = numerator < 0 ? -1 : 1;
  const abs = Math.abs(numerator);
  return sign * Math.floor((abs * 2 + denominator) / (2 * denominator));
}

/**
 * Převede částku na celé haléře.
 * Bere i string z PostgreSQL (`numeric` chodí jako text), aby se cesta
 * DB → JSON → výpočet nezaokrouhlila dvakrát jinak.
 */
export function toCents(value: number | string | null | undefined): number {
  if (value === null || value === undefined || value === "") return 0;
  const parsed = typeof value === "number" ? value : Number(String(value).replace(",", "."));
  if (!Number.isFinite(parsed)) return 0;
  return Math.round(Math.abs(parsed) * CENTS) * (parsed < 0 ? -1 : 1);
}

/** Zpět na koruny s haléři pro JSON a UI. */
export function fromCents(cents: number): number {
  return Math.round(cents) / CENTS;
}

/**
 * Cena za množství: quantity × rate s half-up zaokrouhlením na haléře.
 * Počítá se v celých číslech, takže 3 × 6,5 Kč je přesně 19,50 Kč a
 * 0,333 × 1,9 Kč je 0,63 Kč, ne 0,6327…
 */
export function multiplyCents(quantity: number, ratePerUnit: number | string): number {
  if (!Number.isFinite(quantity) || quantity <= 0) return 0;
  const q = Math.round(quantity * QUANTITY_SCALE);
  const r = Number(ratePerUnit);
  if (!Number.isFinite(r) || r <= 0) return 0;
  const rateScaled = Math.round(r * RATE_SCALE);
  // q × rateScaled je v jednotkách 1/1000 × 1/10000 = 1/10 000 000 koruny.
  // Na haléře převedeme dělením 100 000.
  return divRoundHalfUp(q * rateScaled, (QUANTITY_SCALE * RATE_SCALE) / CENTS);
}

/** Kolik jednotek se vejde do částky (pro rozdělení události na hranici). */
export function unitsWithinCents(availableCents: number, ratePerUnit: number | string): number {
  const r = Number(ratePerUnit);
  if (!Number.isFinite(r) || r <= 0) return Number.POSITIVE_INFINITY;
  const rateScaled = Math.round(r * RATE_SCALE);
  // Délka v jednotkách = haléře × 100 000 / rateScaled, zaokrouhleno dolů na 1/1000.
  const q = Math.floor((availableCents * (QUANTITY_SCALE * RATE_SCALE)) / (CENTS * rateScaled));
  return q / QUANTITY_SCALE;
}

/** Součet řady částek bez ztráty: vždy v haléřích. */
export function sumCents(values: (number | string | null | undefined)[]): number {
  return values.reduce<number>((total, value) => total + toCents(value), 0);
}

/** Zaokrouhlení množství na 3 desetinná místa (stejné jako numeric(14,3)). */
export function roundQuantity(value: number): number {
  return Math.round(value * QUANTITY_SCALE) / QUANTITY_SCALE;
}
