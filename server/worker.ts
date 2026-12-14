/**
 * rBoard background worker.
 * Samostatný proces (stejný image, jiný příkaz) – modulární monolit,
 * ne mikroslužby. Zpracovává frontu úloh a připravuje Fázi 2–5.
 */
import { writeFileSync } from "node:fs";
import { env } from "./config";
import { authPool } from "./db";
import { claimJob, completeJob, failJob, pruneJobs, queueStats, type Job } from "./queue";
import { syncDueRemote } from "./assistant-sync";
import { ingestVapiMessage, type VapiMessage } from "./vapi-ingest";
import { drainAutomations } from "./automations/engine";
import { runDueSubscriptionBilling } from "./pricing/billing";

const handlers: Record<string, (job: Job) => Promise<void>> = {
  async "usage.recompute_limits"(job) {
    // Fáze 2: přepočet čerpání limitů a odeslání upozornění na 75/90/100 %.
    console.log(`[worker] usage.recompute_limits (job ${job.id}) – připraveno pro Fázi 2`, job.payload);
  },
  async "notifications.email"(job) {
    // Fáze 2: odeslání e-mailu přes SMTP. Bez konfigurace se úloha jen zaloguje.
    console.log(`[worker] notifications.email (job ${job.id}) – SMTP není nakonfigurováno`, job.payload);
  },
  async "billing.generate_monthly"(job) {
    // Automatické opakované účtování předplatného (migrace 034).
    // Idempotence na období drží databáze, takže opakovaný běh úlohy
    // ani restart workeru nemůže období účtovat dvakrát.
    const summary = await runDueSubscriptionBilling();
    console.log(`[worker] billing.generate_monthly (job ${job.id})`, JSON.stringify(summary), job.payload);
  },
  async "vapi.sync_assistant"(job) {
    // Skutečné pozastavení/obnovení asistenta u Vapi + ověření odpovědi.
    const results = await syncDueRemote(20);
    console.log(`[worker] vapi.sync_assistant (job ${job.id})`, JSON.stringify(results));
  },
  async "vapi.ingest_webhook"(job) {
    // Opakované zpracování události, která při prvním pokusu selhala.
    // Idempotence je zajištěná v `webhook_deliveries`, takže opakování
    // nemůže vytvořit druhý hovor.
    const message = job.payload.message as VapiMessage | undefined;
    if (!message) throw new Error("Úloha nemá payload.message");
    const outcome = await ingestVapiMessage(message);
    if (outcome.status === "failed") {
      // Vyhodíme, aby fronta zkusila znovu podle max_attempts.
      throw new Error(outcome.reason ?? "Zpracování selhalo");
    }
    console.log(`[worker] vapi.ingest_webhook (job ${job.id}) → ${outcome.status}`);
  },
  async "maintenance.retention"(job) {
    const removed = await pruneJobs(30);
    console.log(`[worker] maintenance.retention (job ${job.id}) – odstraněno ${removed} starých úloh`);
  },
};

let running = true;
const shutdown = () => {
  running = false;
  console.log("[worker] dostal jsem signál, dokončuji aktuální úlohu…");
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

async function loop() {
  console.log(`[worker] start, poll ${env.worker.pollMs} ms, prostředí ${env.nodeEnv}`);
  let lastStats = Date.now();

  const heartbeatFile = process.env.RBOARD_WORKER_HEARTBEAT ?? "/tmp/rboard-worker-heartbeat";
  // Scheduler předplatného: totéž jako automatizace – periodický drain
  // v hlavní smyčce (plus úloha pro ruční plánování). Dotaz je levný
  // (index na next_billing_date), běh omezujeme na 1× za minutu.
  let lastBillingRun = 0;

  while (running) {
    let worked = false;
    // Heartbeat pro Docker healthcheck – bez závislosti na pgrep/curl.
    try {
      writeFileSync(heartbeatFile, String(Date.now()));
    } catch {
      // /tmp nemusí být zapisovatelné; healthcheck pak jen nesvítí zeleně.
    }
    try {
      // Automation engine jede ve stejné smyčce, ale bez nového typu úlohy
      // v `jobs`. Claim si drží sám; chyba jednoho běhu nezastaví frontu.
      const automations = await drainAutomations({ limit: 10 });
      if (automations.claimed > 0) worked = true;
      if (Date.now() - lastBillingRun > 60_000) {
        lastBillingRun = Date.now();
        const billing = await runDueSubscriptionBilling();
        if (billing.charged > 0 || billing.failed > 0) {
          console.log("[worker] billing scheduler:", JSON.stringify(billing));
          worked = true;
        }
      }
      const job = await claimJob();
      if (job) {
        worked = true;
        const handler = handlers[job.kind];
        if (!handler) {
          await failJob(job, new Error(`Neznámý typ úlohy: ${job.kind}`));
        } else {
          try {
            await handler(job);
            await completeJob(job.id);
          } catch (error) {
            console.error(`[worker] úloha ${job.kind}#${job.id} selhala:`, error);
            await failJob(job, error);
          }
        }
      }
    } catch (error) {
      console.error("[worker] chyba smyčky:", error);
    }

    if (Date.now() - lastStats > 60_000) {
      lastStats = Date.now();
      const stats = await queueStats().catch(() => ({}));
      console.log("[worker] stav fronty:", JSON.stringify(stats));
    }

    if (!worked) await new Promise((resolve) => setTimeout(resolve, env.worker.pollMs));
  }

  await authPool.end();
  process.exit(0);
}

loop().catch((error) => {
  console.error("[worker] nepodařilo se spustit:", error);
  process.exit(1);
});
