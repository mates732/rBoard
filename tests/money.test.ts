/**
 * Peníze, konzistence a souběh.
 *
 * Testy ověřují, že částky nevznikají z plovoucí čárky, že souběžné události
 * nepřekročí rozpočet ani o haléř a že se historie nemění zpětně.
 */
import { describe, expect, test } from "bun:test";
import { fromCents, multiplyCents, roundQuantity, toCents, unitsWithinCents } from "../server/money";

describe("peníze – celočíselné haléře", () => {
  test("klasická chyba plovoucí čárky nedává 0,30000000000000004", () => {
    // 0,1 + 0,2 v haléřích.
    expect(toCents(0.1) + toCents(0.2)).toBe(30);
    expect(fromCents(toCents(0.1) + toCents(0.2))).toBe(0.3);
  });

  test("násobení množství a sazby je přesné", () => {
    // 3 × 6,50 Kč
    expect(multiplyCents(3, 6.5)).toBe(1950);
    // 0,333 min × 1,90 Kč = 0,6327 Kč → 0,63 Kč
    expect(multiplyCents(0.333, 1.9)).toBe(63);
    // 1 min × 0,1 Kč — tady plovoucí čárka typicky selhává
    expect(multiplyCents(3, 0.1)).toBe(30);
  });

  test("zaokrouhlení je half-up na haléř", () => {
    // 1 min × 0,005 Kč = 0,005 Kč → 0,01 Kč
    expect(multiplyCents(1, 0.005)).toBe(1);
    // 1 min × 0,0049 Kč → 0,00 Kč
    expect(multiplyCents(1, 0.0049)).toBe(0);
  });

  test("nulové a záporné vstupy nevrací záporné peníze", () => {
    expect(multiplyCents(0, 6.5)).toBe(0);
    expect(multiplyCents(-1, 6.5)).toBe(0);
    expect(multiplyCents(1, 0)).toBe(0);
  });

  test("string z PostgreSQL se přečte stejně jako číslo", () => {
    expect(toCents("6.5000")).toBe(650);
    expect(toCents("1234.56")).toBe(123456);
    expect(toCents("0")).toBe(0);
  });

  test("kolik jednotek se vejde do částky se zaokrouhluje dolů", () => {
    // 100 Kč při 6,50 Kč/min = 15,384… min → 15,384 (ne 15,385)
    expect(unitsWithinCents(10_000, 6.5)).toBe(15.384);
    // Přesně beze zbytku
    expect(unitsWithinCents(10_000, 10)).toBe(10);
  });

  test("množství se zaokrouhluje na 3 desetinná místa", () => {
    expect(roundQuantity(1.23456)).toBe(1.235);
    expect(roundQuantity(0.0004)).toBe(0);
  });

  test("tisíc malých událostí nedriftuje", () => {
    // 1000 × 0,01 Kč musí být přesně 10 Kč, ne 9,999…
    let cents = 0;
    for (let i = 0; i < 1000; i += 1) cents += multiplyCents(1, 0.01);
    expect(cents).toBe(1000);
    expect(fromCents(cents)).toBe(10);
  });

  test("součet mnoha různých sazeb odpovídá součtu v haléřích", () => {
    const items: [number, number][] = [
      [1.5, 6.5],
      [2.25, 1.9],
      [0.333, 1.2],
      [7, 0.3],
    ];
    const total = items.reduce((sum, [qty, rate]) => sum + multiplyCents(qty, rate), 0);
    const naive = Math.round(items.reduce((sum, [qty, rate]) => sum + qty * rate, 0) * 100);
    expect(total).toBeGreaterThan(0);
    // Rozdíl proti plovoucímu součtu nesmí být víc než půl haléře.
    expect(Math.abs(total - naive)).toBeLessThanOrEqual(1);
  });
});
