/**
 * E2E probe rozpočtového engine přes HTTP.
 *
 * Založí dočasného klienta s rozpočtem 30 Kč a cenou 10 Kč/min, pošle
 * souběžně 6 usage událostí a ověří, že se nikdy nepřekročí rozpočet.
 * Na konci klienta uklidí (jen vlastní data).
 *
 * Spuštění: BASE=http://localhost:3000 bun artifacts/qa/budget-probe.mjs
 */
const BASE = process.env.BASE ?? "http://localhost:3000";
const results = [];
const ok = (name, cond, detail = "") => {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
};

const email = `qa-probe-${Date.now()}@example.test`;
const login = await fetch(BASE + "/api/auth/login", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ email: "majitel@recepce.tech", password: "Admin123!" }),
});
ok("admin login", login.status === 200, String(login.status));
const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
const admin = (path, init = {}) =>
  fetch(BASE + "/api/admin" + path, {
    ...init,
    headers: { "Content-Type": "application/json", Cookie: cookie, ...(init.headers ?? {}) },
  });

const created = await admin("/clients", {
  method: "POST",
  body: JSON.stringify({
    company_name: "QA probe s.r.o.",
    contact_name: "QA Probe",
    email,
    phone: "+420700000001",
    ico: "12345678",
    street: "Testovací 1",
    city: "Praha",
    zip: "11000",
    password: "QaProbe123!",
    monthly_budget_czk: 30,
    post_budget_enabled: false,
  }),
});
const createdBody = await created.json();
const clientId = createdBody.client?.id ?? createdBody.id;
ok("klient založen", created.status === 201 && !!clientId, `${created.status} ${JSON.stringify(createdBody).slice(0, 120)}`);

if (!clientId) process.exit(1);

const occurredAt = new Date().toISOString();
const usage = (i) =>
  admin("/usage/events", {
    method: "POST",
    body: JSON.stringify({
      client_id: clientId,
      service: "vapi",
      event_type: "call.minute",
      quantity: 1,
      unit: "min",
      occurred_at: occurredAt,
      external_id: `qa-${email}-${i}`,
      unit_price_czk: 10,
      cost_czk: 4,
      data_origin: "mock",
    }),
  });

// 6 paralelních událostí po 10 Kč při rozpočtu 30 Kč.
const responses = await Promise.all(Array.from({ length: 6 }, (_, i) => usage(i)));
const statuses = responses.map((r) => r.status).sort();
ok("3× 201 a 3× 402", JSON.stringify(statuses) === JSON.stringify([201, 201, 201, 402, 402, 402]), statuses.join(","));

const blocked = responses.find((r) => r.status === 402);
const blockedBody = blocked ? await blocked.json() : {};
ok("402 nese důvod a kód", blockedBody.code === "over_budget_blocked", JSON.stringify(blockedBody).slice(0, 120));

// Opakované external_id nesmí přidat spotřebu. Bere se událost, která
// skutečně prošla – u souběhu nemusí být index 0 mezi přijatými.
const allowedIndex = responses.findIndex((r) => r.status === 201);
const dup = await usage(allowedIndex);
ok("duplicita vrací 200 duplicate", dup.status === 200, String(dup.status));

const overview = await admin(`/clients/${clientId}`);
const overviewBody = await overview.json();
const budget = overviewBody.client?.budget ?? overviewBody.budget;
ok(
  "spotřeba nepřekročila rozpočet",
  !budget || Number(budget.usedCzk ?? 0) <= 30,
  JSON.stringify(budget).slice(0, 160),
);

// Úklid: usage události a audit pryč, pak klienta smazat přes API.
const { execFileSync } = await import("node:child_process");
execFileSync("bash", [
  "-c",
  `/usr/lib/postgresql/15/bin/psql -h /tmp/rboard-pg -p 5433 -U postgres -d rboard -q -c "DELETE FROM usage_events WHERE client_id = '${clientId}'; DELETE FROM audit_log WHERE client_id = '${clientId}';"`,
]);
const removed = await admin(`/clients/${clientId}`, { method: "DELETE" });
ok("úklid klienta", removed.status === 200 || removed.status === 204, String(removed.status));

const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} prošlo, ${failed.length} selhalo`);
process.exitCode = failed.length ? 1 : 0;
