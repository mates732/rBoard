/**
 * Oslovení klienta a české skloňování.
 *
 * Regrese z vizuální kontroly: portál oslovil klienta „Dobrý den, MUDr.“,
 * protože bral první slovo z `contact_name`. Tituly se proto přeskakují.
 */
import { describe, expect, test } from "bun:test";
import { firstName, sentence } from "../src/names";

describe("firstName", () => {
  test("přeskočí titul před jménem", () => {
    expect(firstName("MUDr. Lucie Horáková")).toBe("Lucie");
    expect(firstName("Bc. Jan Novák")).toBe("Jan");
    expect(firstName("Mgr. et Mgr. Petra Malá")).toBe("Petra");
  });

  test("zvládne titul za jménem i s čárkou", () => {
    expect(firstName("Ing. Jan Novák, MBA")).toBe("Jan");
    expect(firstName("Jan Novák, Ph.D.")).toBe("Jan");
  });

  test("jediné slovo bere jako jméno, samotný titul ne", () => {
    expect(firstName("Novák")).toBe("Novák");
    expect(firstName("MUDr.")).toBeNull();
    expect(firstName("Ing.")).toBeNull();
  });

  test("prázdné a chybějící jméno vrátí null, ne prázdný řetězec", () => {
    expect(firstName("")).toBeNull();
    expect(firstName("   ")).toBeNull();
    expect(firstName(null)).toBeNull();
    expect(firstName(undefined)).toBeNull();
  });
});

describe("sentence", () => {
  test("neduplikuje tečku u právní formy", () => {
    expect(sentence("DentalCare Praha s.r.o.")).toBe("DentalCare Praha s.r.o.");
    expect(sentence("Novák Auto s.r.o.")).toBe("Novák Auto s.r.o.");
  });

  test("tečku doplní, když chybí", () => {
    expect(sentence("FitLine Studio")).toBe("FitLine Studio.");
    expect(sentence("Pekařství U Houdků")).toBe("Pekařství U Houdků.");
  });

  test("jiná koncová interpunkce zůstane", () => {
    expect(sentence("Kdo to ví?")).toBe("Kdo to ví?");
    expect(sentence("Pozor!")).toBe("Pozor!");
  });

  test("prázdný vstup zůstane prázdný", () => {
    expect(sentence("   ")).toBe("");
  });
});
