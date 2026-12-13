/**
 * E2E probe Vapi webhooku se skutečně vypočítaným podpisem.
 *
 * Ověřuje, co audit dosud netestoval: že platný HMAC projde a že se z payloadu
 * zapíše jen to, co má – hovor u správného klienta, bez presigned URL.
 * Data jsou označená `qa-wh-` a na konci se uklidí.
 *
 * Spuštění: API_BASE=http://localhost:3001 bun artifacts/qa/webhook-probe.mjs
 */
import { createHmac } from "node:crypto";
import { execFileSync } from "node:child_process";

const BASE = process.env.API_BASE ?? "http://localhost:3001";
const SECRET = process.env.VAPI_WEBHOOK_SECRET ?? "dev-local-vapi-secret";
const PSQL = "/usr/lib/postgresql/15/bin/psql";
const results = [];
const ok = (name, cond, detail = "") => {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
};

function sql(query) {
  return execFileSync(
    PSQL,
    ["-h", "/tmp/rboard-pg", "-p", "5433", "-U", "postgres", "-Atc", query, "-d", "rboard"],
    { encoding: "utf8" },
  ).trim();
}

async function send(message, { secret = SECRET, timestamp = Date.now(), raw } = {}) {
  const body = raw ?? JSON.stringify({ message });
  const signature = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
  const response = await fetch(BASE + "/api/webhooks/vapi", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-timestamp": String(timestamp),
      "x-signature": signature,
    },
    body,
  });
  return { status: response.status, body: await response.json().catch(() => null) };
}

// Vezmeme skutečného demo asistenta a jeho klienta.
const [assistantExternalId, clientId] = sql(
  "select a.external_id || '|' || a.client_id from assistants a where a.external_id like 'mock-asst-%' order by 1 limit 1",
).split("|");
ok("demo asistent existuje", !!assistantExternalId && !!clientId, `${assistantExternalId}`);

const callId = `qa-wh-${Date.now()}`;
const presigned = "https://storage.vapi.ai/presigned/secret-token-abc123";
const message = {
  type: "end-of-call-report",
  call: { id: callId, type: "inboundPhoneCall", durationSeconds: 95, status: "ended" },
  customer: { number: "+420777999111" },
  assistant: { id: assistantExternalId },
  startedAt: new Date(Date.now() - 95_000).toISOString(),
  endedAt: new Date().toISOString(),
  endedReason: "customer-ended-call",
  analysis: { summary: "QA probe: zákazník se ptal na otevírací dobu." },
  artifact: {
    transcript: "Zákazník: Dobrý den.\nAsistent: Dobrý den, jak mohu pomoci?",
    // Stabilní odkaz bez podpisu se uloží jako reference pro server-side proxy.
    recordingUrl: "https://storage.vapi.ai/recording/qa-stable-ref.mp3",
    presignedMonoUrl: presigned,
  },
};

const first = await send(message);
ok("platný podpis → 200", first.status === 200, `${first.status} ${JSON.stringify(first.body).slice(0, 120)}`);
ok("stav processed", first.body?.status === "processed", String(first.body?.status));

const row = sql(
  `select c.client_id || '|' || coalesce(c.recording_ref,'null') || '|' || coalesce(c.outcome,'null')
     from calls c where c.external_id = '${callId}'`,
);
const [storedClient, recordingRef, outcome] = row.split("|");
ok("hovor vznikl u správného klienta", storedClient === clientId, `${storedClient}`);
ok("outcome odpovídá důvodu ukončení", outcome === "answered", String(outcome));

// Presigned URL se nesmí uložit nikde v řádku hovoru.
const leaked = sql(
  `select count(*) from calls where external_id = '${callId}'
     and (coalesce(recording_ref,'') like '%secret-token%' or coalesce(transcript,'') like '%secret-token%'
          or coalesce(summary,'') like '%secret-token%')`,
);
ok("presigned URL není v hovoru", leaked === "0", `nálezů: ${leaked}`);
ok("stabilní ref se uložil", String(recordingRef ?? "").includes("qa-stable-ref"), String(recordingRef ?? "").slice(0, 60));

// Druhý hovor: poskytovatel pošle podepsanou URL. Nesmí se uložit.
const signedCallId = `${callId}-signed`;
await send({
  type: "end-of-call-report",
  call: { id: signedCallId, type: "inboundPhoneCall", durationSeconds: 30, status: "ended" },
  assistant: { id: assistantExternalId },
  endedAt: new Date().toISOString(),
  endedReason: "customer-ended-call",
  artifact: { recordingUrl: "https://s3.example.cz/rec.mp3?X-Amz-Signature=abc&Expires=999" },
});
ok("podepsaná URL se neuloží", sql(`select count(*) from calls where external_id = '${signedCallId}' and recording_ref is not null`) === "0");

// Evidence doručení musí existovat a být očištěná.
const delivery = sql(
  `select count(*) from webhook_deliveries where payload::text like '%secret-token%' and external_id = '${callId}'`,
);
ok("presigned URL není v evidenci doručení", delivery === "0", `nálezů: ${delivery}`);

// Stejné doručení podruhé nesmí založit druhý hovor.
const replay = await send(message);
ok("replay → 200", replay.status === 200, String(replay.status));
const callCount = sql(`select count(*) from calls where external_id = '${callId}'`);
ok("replay nevytvořil duplicitu", callCount === "1", `řádků: ${callCount}`);

// Neznámý asistent: potvrzeno, ale nic se nezapíše.
const unknownCallId = `${callId}-unknown`;
const unknown = await send({
  type: "end-of-call-report",
  call: { id: unknownCallId, type: "inboundPhoneCall", durationSeconds: 10, status: "ended" },
  assistant: { id: "qa-unknown-assistant" },
  endedAt: new Date().toISOString(),
});
ok("neznámý asistent → 200 ignored", unknown.status === 200 && unknown.body?.status === "ignored", `${unknown.status} ${String(unknown.body?.status)}`);
ok("neznámý asistent nezapsal hovor", sql(`select count(*) from calls where external_id = '${unknownCallId}'`) === "0");

// Špatný podpis a starý timestamp se odmítnou i s platným tvarem.
const bad = await send(message, { secret: "wrong-secret" });
ok("špatný podpis → 401", bad.status === 401, String(bad.status));
const stale = await send(message, { timestamp: Date.now() - 60 * 60 * 1000 });
ok("starý timestamp → 401", stale.status === 401, String(stale.status));

// Úklid vlastních dat.
sql(
  `delete from webhook_deliveries where external_id like '${callId}%';
   delete from calls where external_id like '${callId}%';`,
);
ok("úklid", sql(`select count(*) from calls where external_id like '${callId}%'`) === "0");

const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} prošlo, ${failed.length} selhalo`);
process.exitCode = failed.length ? 1 : 0;
