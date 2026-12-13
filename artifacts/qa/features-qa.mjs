/**
 * Browser QA – Feature Management.
 *
 * Ověřuje v reálném prohlížeči:
 *   1. admin login a novou sekci „Prémiové funkce“ se třemi stavy,
 *   2. že nedodělaná funkce je vidět jako Nedoděláno / Vypnuto,
 *   3. klienta s nulou hovorů: Activity Center zapnutá → prázdná stránka,
 *   4. klienta se hovory: plný seznam,
 *   5. vypnutou funkci: odkaz zmizí a přímá URL přesměruje.
 *
 * Zakládá si vlastní klienty (prefix test-qa-) a po sobě je uklidí.
 */
import { chromium } from "/opt/freecode-tools/node_modules/playwright/index.mjs";

const BASE = "http://127.0.0.1:3000";
const API = "http://127.0.0.1:3001";
const OUT = "artifacts/qa";
const ADMIN = { email: "majitel@recepce.tech", password: "Admin123!" };
const PASSWORD = "QaFeature123!";

const { startTestServer } = await import("../../tests/server.ts");
const helpers = await import("../../tests/helpers.ts");

const app = await startTestServer();
const created = [];
const problems = [];
const consoleErrors = [];

async function makeClient(withCalls) {
  const client = await helpers.createTestClient({ password: PASSWORD, calls: withCalls ? 3 : 0 });
  created.push(client.clientId);
  // Zapneme Activity Center přes admin API (stejná cesta jako UI).
  const response = await fetch(`${API}/api/admin/clients/${client.clientId}/features/activity_center`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Cookie: app.cookie },
    body: JSON.stringify({ enabled: true }),
  });
  if (response.status !== 200) problems.push(`zapnutí Activity Center selhalo (${response.status})`);
  return client;
}

const empty = await makeClient(false);
const busy = await makeClient(true);

const browser = await chromium.launch({
  executablePath: "/usr/lib/chromium/chromium-headless-shell",
  args: ["--no-sandbox"],
});

async function page(width, height) {
  const context = await browser.newContext({ viewport: { width, height }, locale: "cs-CZ" });
  const p = await context.newPage();
  p.on("pageerror", (e) => consoleErrors.push(`${width}px ${e.message.slice(0, 160)}`));
  p.on("console", (m) => {
    if (m.type() === "error") consoleErrors.push(`${width}px ${m.text().slice(0, 160)}`);
  });
  return { context, p };
}

async function login(p, who) {
  await p.goto(`${BASE}/login`, { waitUntil: "networkidle" });
  await p.fill('input[type="email"], input[name="email"]', who.email);
  await p.fill('input[type="password"]', who.password);
  await p.click('button[type="submit"]');
  await p.waitForURL((url) => !url.pathname.includes("login"), { timeout: 15000 });
  await p.waitForLoadState("networkidle");
}

async function overflow(p) {
  return p.evaluate(() => Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth));
}

/* ----------------------------- admin: sekce funkcí ---------------------------- */
for (const [width, height] of [[1440, 1000], [390, 844]]) {
  const { context, p } = await page(width, height);
  await login(p, ADMIN);

  await p.goto(`${BASE}/admin/klienti/${empty.clientId}`, { waitUntil: "networkidle" });
  await p.getByRole("button", { name: "Prémiové funkce" }).click();
  await p.waitForSelector(".feature-row", { timeout: 15000 });
  await p.waitForTimeout(400);
  await p.screenshot({ path: `${OUT}/features-admin-${width}.png`, fullPage: true });

  const over = await overflow(p);
  if (over > 0) problems.push(`admin ${width}px přetéká o ${over}px`);

  // CSS text-transform převádí na velká písmena – porovnáváme bez ohledu na case.
  const groups = (await p.locator(".feature-group-title").allInnerTexts()).map((t) =>
    t.trim().toLowerCase(),
  );
  for (const label of ["komunikační kanály", "prémiové funkce", "automatizace"]) {
    if (!groups.includes(label)) problems.push(`chybí kategorie ${label} (${groups.join("|")})`);
  }

  const rows = await p.locator(".feature-row").count();
  if (rows !== 10) problems.push(`očekáváno 10 funkcí, nalezeno ${rows}`);

  // Tři stavy musí být u každé funkce – a číst se musí z aria-label,
  // protože bez barvy nese informaci ikona.
  const chips = await p.locator(".feature-states").first().locator(".badge").evaluateAll((nodes) =>
    nodes.map((n) => n.getAttribute("aria-label") ?? ""),
  );
  if (chips.length !== 3) problems.push(`první funkce nemá 3 stavy: ${chips.join("|")}`);
  if (chips.some((c) => !/^(Zapnuto|Nakonfigurováno|V provozu): (ano|ne)$/.test(c))) {
    problems.push(`stavy nemají čitelný popis: ${chips.join("|")}`);
  }

  // Nedodělaná funkce musí být označená.
  const body = await p.locator("body").innerText();
  if (!body.includes("Nedoděláno")) problems.push("chybí označení Nedoděláno u nehotových funkcí");

  // Activity Center je zapnutá a v provozu.
  const activityRow = p.locator(".feature-row", { hasText: "Activity Center" }).first();
  const activityText = await activityRow.innerText();
  if (!/V provozu/.test(activityText)) problems.push(`Activity Center není V provozu: ${activityText.slice(0, 120)}`);

  // Přepnutí kanálu a varování, že klient nic neuvidí.
  if (width === 1440) {
    const smsRow = p.locator(".feature-row", { hasText: "SMS" }).first();
    await smsRow.locator(".switch").click();
    await p.waitForTimeout(1200);
    const after = await smsRow.innerText();
    if (!/Zapnuto/.test(after)) problems.push("SMS po zapnutí nehlásí Zapnuto");
    if (!/neuvidí|nedodělan|Nedoděláno/i.test(after)) problems.push("u zapnuté SMS chybí varování");
    // „V provozu“ se čte jen z aria-label; v textu je u vypnutého stavu taky.
    const states = await smsRow.locator(".feature-states .badge").evaluateAll((nodes) =>
      nodes.map((n) => n.getAttribute("aria-label") ?? ""),
    );
    if (states[2] !== "V provozu: ne") {
      problems.push(`nedodělaná SMS má stav provozu ${states[2]}, čekáno ne`);
    }
    await p.screenshot({ path: `${OUT}/features-admin-sms.png`, fullPage: true });
    // Uklidit – ať test nezasahuje do dalších kroků.
    await smsRow.locator(".switch").click();
    await p.waitForTimeout(900);
  }

  await context.close();
}

/* --------------------- klient: Activity Center bez hovorů -------------------- */
{
  const { context, p } = await page(1440, 1000);
  await login(p, { email: empty.email, password: PASSWORD });

  const nav = await p.locator(".sidebar .nav-link").allInnerTexts();
  if (!nav.some((t) => t.trim() === "Aktivita")) problems.push("Aktivita chybí v menu (prázdný klient)");

  await p.goto(`${BASE}/portal/aktivita`, { waitUntil: "networkidle" });
  await p.waitForTimeout(700);
  await p.screenshot({ path: `${OUT}/activity-empty.png`, fullPage: true });

  if (!p.url().includes("/portal/aktivita")) problems.push("prázdný klient byl přesměrován pryč z Aktivity");
  const text = await p.locator("body").innerText();
  if (!/Zatím žádné interakce|žádné interakce/i.test(text)) {
    problems.push("prázdný stav Aktivity nemá očekávaný text");
  }

  const over = await overflow(p);
  if (over > 0) problems.push(`prázdná Aktivita přetéká o ${over}px`);
  await context.close();
}

/* --------------------- klient: Activity Center s hovory --------------------- */
for (const [width, height] of [[1440, 1000], [390, 844]]) {
  const { context, p } = await page(width, height);
  await login(p, { email: busy.email, password: PASSWORD });
  await p.goto(`${BASE}/portal/aktivita`, { waitUntil: "networkidle" });
  await p.waitForTimeout(700);
  await p.screenshot({ path: `${OUT}/activity-filled-${width}.png`, fullPage: true });

  const rows = await p.locator("tbody tr").count();
  if (rows !== 3) problems.push(`${width}px: očekávány 3 hovory, nalezeno ${rows}`);

  const over = await overflow(p);
  if (over > 0) problems.push(`plná Aktivita ${width}px přetéká o ${over}px`);

  if (width === 1440) {
    await p.locator("tbody tr a.btn", { hasText: "Detail" }).first().click();
    await p.waitForURL(/\/portal\/aktivita\/[0-9a-f-]{36}/, { timeout: 10000 });
    await p.waitForLoadState("networkidle");
    await p.waitForTimeout(400);
    await p.screenshot({ path: `${OUT}/activity-detail.png`, fullPage: true });
    const detail = await p.locator("body").innerText();
    // Bez zapnutých přepisů se nesmí ukazovat cizí data ani tvrdit, že jsou.
    if (/Interní přepis/.test(detail)) problems.push("detail ukázal přepis bez oprávnění");
    const dOver = await overflow(p);
    if (dOver > 0) problems.push(`detail přetéká o ${dOver}px`);
  }
  await context.close();
}

/* ------------------------------- klient: vypnuto ---------------------------- */
{
  await fetch(`${API}/api/admin/clients/${busy.clientId}/features/activity_center`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Cookie: app.cookie },
    body: JSON.stringify({ enabled: false }),
  });

  const { context, p } = await page(1440, 1000);
  await login(p, { email: busy.email, password: PASSWORD });
  const nav = await p.locator(".sidebar .nav-link").allInnerTexts();
  if (nav.some((t) => t.trim() === "Aktivita")) problems.push("Aktivita zůstala v menu po vypnutí");

  await p.goto(`${BASE}/portal/aktivita`, { waitUntil: "networkidle" });
  await p.waitForTimeout(700);
  if (p.url().includes("/portal/aktivita")) problems.push("přímá URL nefunguje jako blokovaná");
  await p.screenshot({ path: `${OUT}/activity-disabled.png`, fullPage: true });

  // A API musí odmítnout i přímé volání.
  const api = await fetch(`${API}/api/portal/activity`, {
    headers: { Cookie: (await context.cookies()).map((c) => `${c.name}=${c.value}`).join("; ") },
  });
  if (api.status !== 403) problems.push(`API při vypnuté funkci vrátilo ${api.status}, čekáno 403`);
  await context.close();
}

await browser.close();

// Úklid testovacích klientů.
for (const id of created) {
  await helpers.authPool.query(`DELETE FROM users WHERE client_id = $1`, [id]);
  await helpers.cleanupClient(id);
}
await app.close();

console.log(JSON.stringify({ problems, consoleErrors: consoleErrors.slice(0, 8) }, null, 2));
process.exit(problems.length ? 1 : 0);
