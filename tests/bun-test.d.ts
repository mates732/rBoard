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
    toBe(expected: unknown): void;
    toEqual(expected: unknown): void;
    toContain(expected: unknown): void;
    toBeGreaterThan(expected: number): void;
    toBeGreaterThanOrEqual(expected: number): void;
    toBeLessThan(expected: number): void;
    toBeLessThanOrEqual(expected: number): void;
    toHaveLength(expected: number): void;
    toHaveProperty(key: string, value?: unknown): void;
    toBeUndefined(): void;
    toBeNull(): void;
    toBeTruthy(): void;
    toBeFalsy(): void;
    toMatch(expected: RegExp): void;
    toMatchObject(expected: unknown): void;
    toStartWith(expected: string): void;
    toThrow(expected?: unknown): void;
    toHaveBeenCalled(): void;
    toHaveBeenCalledTimes(times: number): void;
    not: Matchers<T>;
    rejects: Matchers<unknown>;
    resolves: Matchers<Awaited<T>>;
  };
  export function expect<T>(actual: T): Matchers<T>;
  export function spyOn(
    target: object,
    method: string,
  ): { mockRestore(): void; mockClear(): void; mockReset(): void };
}

/** Minimální globální `Bun` pro typy v testech (spawnSync/file/serve). */
declare const Bun: {
  spawnSync(
    command: string[],
    options?: Record<string, unknown>,
  ): { exitCode: number; stdout: Uint8Array; stderr: Uint8Array };
  file(path: string): { text(): Promise<string> };
  serve(options: {
    port?: number;
    hostname?: string;
    fetch(request: Request): Response | Promise<Response>;
    [key: string]: unknown;
  }): {
    port: number;
    url: URL;
    stop(closeActive?: boolean): void | Promise<void>;
  };
};
