/**
 * Minimální deklarace pro `bun:test`.
 *
 * Projekt nemá nainstalované `bun-types` a přidávat je jen kvůli typům by
 * měnilo lockfile. Testy samotné spouští `bun test`; tento soubor jen umožní
 * `tsc` zkontrolovat, že testy neobsahují překlepy v API.
 */
declare module "bun:test" {
  type Fn = () => void | Promise<void>;
  export function test(name: string, fn: Fn, timeout?: number): void;
  export function describe(name: string, fn: () => void): void;
  export function beforeAll(fn: Fn): void;
  export function afterAll(fn: Fn): void;
  export function beforeEach(fn: Fn): void;
  export function afterEach(fn: Fn): void;

  type Matchers<T> = {
    toBe(expected: T): void;
    toEqual(expected: T): void;
    toContain(expected: string): void;
    toBeGreaterThan(expected: number): void;
    toBeGreaterThanOrEqual(expected: number): void;
    toHaveLength(expected: number): void;
    toBeUndefined(): void;
    toBeNull(): void;
    toMatch(expected: RegExp): void;
    toStartWith(expected: string): void;
  };
  export function expect<T>(actual: T): Matchers<T>;
}
