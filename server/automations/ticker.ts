/**
 * Vývojový ticker.
 *
 * Ve Fázi 2D worker obvykle neběží (vývoj i preview mají
 * `RBOARD_WORKER_ENABLED=false`). Bez tickeru by se naplánovaná spuštění
 * nikdy neprovedla a end-to-end ukázka by závisela na ručním zásahu.
 *
 * Ticker je jen pro neprodukční prostředí a jen když worker neběží. V produkci
 * práci vyzvedává worker; dva nezávislé dispatch loopu by sice díky claimu
 * nezpůsobily dvojí odeslání, ale zbytečně by se o práci přetahovaly.
 */
import { env } from "../config";
import { drainAutomations } from "./engine";

const INTERVAL_MS = 5_000;

export function startAutomationTicker(): (() => void) | null {
  if (env.nodeEnv === "production" || env.worker.enabled) return null;

  let stopped = false;
  let running = false;

  const tick = async () => {
    if (stopped || running) return;
    running = true;
    try {
      const summary = await drainAutomations({ limit: 10 });
      if (summary.claimed > 0) {
        console.log(
          `[automations] ticker: ${summary.claimed} spuštění (${summary.succeeded} ok, ${summary.retried} retry, ${summary.skipped} přeskočeno, ${summary.failed} selhalo)`,
        );
      }
    } catch (error) {
      // Ticker nesmí shodit API. Další tik to zkusí znovu.
      console.error(
        `[automations] ticker selhal: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      running = false;
    }
  };

  const timer = setInterval(tick, INTERVAL_MS);
  timer.unref?.();
  void tick();

  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
