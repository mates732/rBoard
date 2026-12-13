/**
 * Adversarialní probe proti běžícímu rBoardu (výchozí http://localhost:3000).
 *
 * Jen čte, přihlašuje se demo účty a posílá neplatné vstupy. Nic nemaže,
 * nic neposílá externím službám.
 *
 * Spuštění: BASE=http://localhost:3000 bun artifacts/qa/attack.mjs
 */
const BASE = process.env.BASE ?? "http://localhost:3000";
const results = [];
function ok(name, cond, detail = "") {
  results.push({ name, pass: !!cond, detail });
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

async function login(email, password) {
  const r = await fetch(BASE + "/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  const raw = r.headers.getSetCookie?.() ?? [r.headers.get("set-cookie") ?? ""];
  const cookie = raw.map((c) => c.split(";")[0]).filter(Boolean).join("; ");
  return { status: r.status, cookie, body: await r.json().catch(() => null) };
}

const json = (cookie, extra = {}) => ({ "Content-Type": "application/json", Cookie: cookie, ...extra });

const admin = await login("majitel@recepce.tech", "Admin123!");
const a = await login("martin@fitline.cz", "Klient123!");
const b = await login("lucie.horakova@dentalcare.cz", "Klient123!");
ok("admin login", admin.status === 200 && !!admin.cookie);
ok("client A login", a.status === 200 && !!a.cookie);
ok("client B login", b.status === 200 && !!b.cookie);

// ---------- authz matice: anon a klient na admin cestách ----------
const adminPaths = [
  "/api/admin/overview",
  "/api/admin/clients",
  "/api/admin/clients/" + crypto.randomUUID(),
  "/api/admin/budget-rates",
  "/api/admin/budget-defaults",
  "/api/admin/assistants",
  "/api/admin/usage",
  "/api/admin/invoices",
  "/api/admin/audit",
  "/api/admin/notifications",
  "/api/admin/automations",
  "/api/admin/appointments?clientId=" + crypto.randomUUID(),
  "/api/admin/crm/handoffs?clientId=" + crypto.randomUUID(),
];
for (const path of adminPaths) {
  const anon = await fetch(BASE + path);
  ok(`anon 401 ${path}`, anon.status === 401, String(anon.status));
  const client = await fetch(BASE + path, { headers: { Cookie: a.cookie } });
  ok(`client 403 ${path}`, client.status === 403, String(client.status));
}

// ---------- IDOR: klient A se ptá na ID klienta B ----------
const bCalls = await fetch(BASE + "/api/portal/calls?page=1", { headers: { Cookie: b.cookie } });
const bCallData = await bCalls.json();
const bCallId = bCallData.calls?.[0]?.id;
const bAssistant = (await (await fetch(BASE + "/api/portal/assistants", { headers: { Cookie: b.cookie } })).json())
  .assistants?.[0]?.id;
ok("B has call id", !!bCallId);
ok("B has assistant id", !!bAssistant);

if (bCallId) {
  const r = await fetch(BASE + "/api/portal/activity/" + bCallId, { headers: { Cookie: a.cookie } });
  const body = await r.text();
  ok("A cannot read B activity detail", r.status === 404 || r.status === 403, `${r.status} ${body.slice(0, 80)}`);
  const rec = await fetch(BASE + "/api/portal/activity/" + bCallId + "/recording", { headers: { Cookie: a.cookie } });
  ok("A cannot read B recording", [403, 404, 409].includes(rec.status), String(rec.status));
}
if (bAssistant) {
  const r = await fetch(BASE + "/api/portal/assistants/" + bAssistant, { headers: { Cookie: a.cookie } });
  const body = await r.text();
  ok("A cannot read B assistant", r.status === 404 || r.status === 403, `${r.status} ${body.slice(0, 80)}`);
}

// ---------- ověření vstupů ----------
const inj = "' OR 1=1 --";
const injRes = await fetch(BASE + "/api/portal/calls?page=" + encodeURIComponent(inj), { headers: { Cookie: a.cookie } });
ok("SQLi v page → 400", injRes.status === 400, String(injRes.status));

for (const [name, url] of [
  ["page abc", "/api/portal/calls?page=abc"],
  ["page 0", "/api/portal/calls?page=0"],
  ["page obří", "/api/portal/calls?page=999999999999999999999"],
  ["notifications limit 10000", "/api/portal/notifications?limit=10000"],
  ["sms page -1", "/api/portal/sms?page=-1"],
]) {
  const r = await fetch(BASE + url, { headers: { Cookie: a.cookie } });
  ok(`žádná 500: ${name}`, r.status < 500, String(r.status));
}

const badJson = await fetch(BASE + "/api/portal/settings", {
  method: "PATCH",
  headers: json(a.cookie),
  body: "{bad json",
});
ok("rozbitý JSON → 400", badJson.status === 400, String(badJson.status));

const wrongType = await fetch(BASE + "/api/portal/settings", {
  method: "PATCH",
  headers: json(a.cookie),
  body: JSON.stringify({ contact_name: { $ne: null }, email: 12345 }),
});
ok("špatné typy → 400", wrongType.status === 400, String(wrongType.status));

const longRes = await fetch(BASE + "/api/portal/settings", {
  method: "PATCH",
  headers: json(a.cookie),
  body: JSON.stringify({ contact_name: "A".repeat(20000) }),
});
ok("příliš dlouhé contact_name → 400", longRes.status === 400, String(longRes.status));

const xss = await fetch(BASE + "/api/portal/settings", {
  method: "PATCH",
  headers: json(a.cookie),
  body: JSON.stringify({ contact_name: "<script>alert(1)</script>" }),
});
ok("XSS zapsán jako čistý text (bez chyby serveru)", xss.status === 200, String(xss.status));

const huge = await fetch(BASE + "/api/portal/settings", {
  method: "PATCH",
  headers: json(a.cookie),
  body: JSON.stringify({ contact_name: "x".repeat(6 * 1024 * 1024) }),
});
ok("tělo > 5 MB → 413", huge.status === 413, String(huge.status));

// ---------- webhook ----------
const payload = JSON.stringify({ message: { type: "end-of-call-report" } });
const whNoSig = await fetch(BASE + "/api/webhooks/vapi", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: payload,
});
ok("webhook bez podpisu → 401", whNoSig.status === 401, String(whNoSig.status));

const whBadSig = await fetch(BASE + "/api/webhooks/vapi", {
  method: "POST",
  headers: { "Content-Type": "application/json", "x-timestamp": String(Date.now()), "x-signature": "deadbeef" },
  body: payload,
});
ok("webhook špatný podpis → 401", whBadSig.status === 401, String(whBadSig.status));

const whOld = await fetch(BASE + "/api/webhooks/vapi", {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    "x-timestamp": String(Date.now() - 60 * 60 * 1000),
    "x-signature": "deadbeef",
  },
  body: payload,
});
ok("webhook starý timestamp → 401", whOld.status === 401, String(whOld.status));

// ---------- hlavičky a cookie ----------
// Pozor: na portu preview (Vite dev) servíruje `/` Vite, ne Express. Hlavičky
// aplikace se proto kontrolují na API procesu (API_BASE, výchozí BASE).
const API_BASE = process.env.API_BASE ?? BASE;
const h = await fetch(API_BASE + "/");
const hdr = (k) => h.headers.get(k);
ok("CSP přítomno", !!hdr("content-security-policy"));
ok("X-Content-Type-Options: nosniff", hdr("x-content-type-options") === "nosniff");
ok("X-Frame-Options: DENY", hdr("x-frame-options") === "DENY");
ok("žádný CORS wildcard", !hdr("access-control-allow-origin"), String(hdr("access-control-allow-origin")));
ok("žádné X-Powered-By", !hdr("x-powered-by"));

const loginHeaders =
  (await fetch(BASE + "/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "martin@fitline.cz", password: "Klient123!" }),
  })).headers.getSetCookie?.()?.[0] ?? "";
ok("session cookie HttpOnly", /HttpOnly/i.test(loginHeaders), loginHeaders.slice(0, 60));
ok("session cookie SameSite=Lax", /SameSite=Lax/i.test(loginHeaders));

// ---------- rate limit ----------
let last = 0;
for (let i = 0; i < 12; i += 1) {
  const r = await fetch(BASE + "/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "rate-limit-probe@example.test", password: "wrong-" + i }),
  });
  last = r.status;
  if (r.status === 429) break;
}
ok("login rate limit → 429", last === 429, String(last));

const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} prošlo, ${failed.length} selhalo`);
for (const f of failed) console.log("  FAILED:", f.name, f.detail);
process.exitCode = failed.length ? 1 : 0;
