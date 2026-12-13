/**
 * Kontrola původu u zápisových požadavků.
 *
 * Regrese k auditu: `RBOARD_TRUSTED_ORIGINS` byl popsaný v `.env.example`,
 * ale kód ho nikdy nečetl, takže cross-site zápis z jiné subdomény stejné
 * domény prošel. Test ověřuje parsování i rozhodnutí, ne middleware v Expressu.
 */
import { describe, expect, test } from "bun:test";
import { isAllowedOrigin, isStateChanging, parseOrigins } from "../server/origin-guard";

describe("kontrola původu", () => {
  test("parsuje veřejnou URL i seznam oddělený čárkou", () => {
    const allowed = parseOrigins("https://board.example.cz", "https://app.example.cz, https://old.example.cz/");
    expect(allowed.has("https://board.example.cz")).toBe(true);
    expect(allowed.has("https://app.example.cz")).toBe(true);
    // Cesta ani koncové lomítko se do originu nepropíšou.
    expect(allowed.has("https://old.example.cz")).toBe(true);
  });

  test("neplatný záznam se ignoruje a server nespadne", () => {
    const allowed = parseOrigins("https://board.example.cz", "nesmysl, ://");
    expect(allowed.size).toBe(1);
  });

  test("cizí origin se odmítne, chybějící projde", () => {
    const allowed = parseOrigins("https://board.example.cz");
    expect(isAllowedOrigin("https://evil.example.cz", allowed)).toBe(false);
    expect(isAllowedOrigin("https://board.example.cz", allowed)).toBe(true);
    // curl/webhook Origin neposílá – bez session cookie nic nezmění.
    expect(isAllowedOrigin(undefined, allowed)).toBe(true);
  });

  test("kontrolují se jen zápisové metody", () => {
    expect(isStateChanging("POST")).toBe(true);
    expect(isStateChanging("delete")).toBe(true);
    expect(isStateChanging("PATCH")).toBe(true);
    expect(isStateChanging("GET")).toBe(false);
    expect(isStateChanging("HEAD")).toBe(false);
    expect(isStateChanging("OPTIONS")).toBe(false);
  });
});

describe("same-origin podle Host", () => {
  test("preview hostitel projde, cizí ne", () => {
    const { isSameOrigin } = require("../server/origin-guard");
    expect(isSameOrigin("https://abc.freecode.build", "abc.freecode.build")).toBe(true);
    expect(isSameOrigin("http://localhost:3000", "localhost:3000")).toBe(true);
    expect(isSameOrigin("https://evil.example.cz", "abc.freecode.build")).toBe(false);
    expect(isSameOrigin(undefined, "abc.freecode.build")).toBe(false);
  });
});
