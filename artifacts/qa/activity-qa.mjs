/**
 * Browser QA pro Activity Center.
 *
 * Projde celý řetěz v reálném prohlížeči:
 *   1. admin zapne funkci v nové sekci „Prémiové funkce“,
 *   2. klientovi se objeví „Aktivita“ v menu a stránka funguje (filtry, detail),
 *   3. po vypnutí odkaz zmizí a přímá URL přesměruje na Přehled,
 *   4. nikde nevzniká horizontální přesah na 1440 px ani 390 px.
 *
 * Spouští se proti běžícímu preview na http://127.0.0.1:3000.
 */
import { chromium } from "/opt/freecode-tools/node_modules/playwright/index.mjs";

const BASE = "http://127.0.0.1:3000";
const OUT = "artifacts/qa";
const ADMIN = { email: "majitel@recepce.tech", password: "Admin123!" };
const CLIENT = { email: "lucie.horakova@dentalcare.cz", password: "Klient123!" };
const CLIENT_ID = "b2284722-33d7-4306-91f5-798816f798ea";

const browser = await chromium.launch({
  executablePath: "/usr/lib/chromium/chromium-headless-shell",
  args: ["--no-sandbox"],
});

const problems = [];
const consoleErrors = [];

async function newPage(width, height) {
  const context = await browser.newContext({ viewport: { width, height }, locale: "cs-CZ" });
  const page = await context.newPage();
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(`${width}px ${page.url()} :: ${msg.text().slice(0, 200)}`);
  });
  page.on("pageerror", (error) => consoleErrors.push(`${width}px ${page.url()} :: ${error.message.slice(0, 200)}`));
  return { context, page };
}

/** Horizontální přesah dokumentu – hlásí jen skutečné přetečení. */
async function overflow(page) {
  return page.evaluate(() => {
    const root = document.documentElement;
    return {
      scroll: root.scrollWidth,
      client: root.clientWidth,
      over: Math.max(0, root.scrollWidth - root.clientWidth),
    };
  });
}

async function shot(page, name) {
  await page.screenshot({ path: `${OUT}/activity-${name}.png`, fullPage: true });
}

async function login(page, who) {
  await page.goto(`${BASE}/login`, { waitUntil: "networkidle" });
  await page.fill('input[type="email"], input[name="email"]', who.email);
  await page.fill('input[type="password"]', who.password);
  await page.click('button[type="submit"]');
  await page.waitForURL((url) => !url.pathname.includes("login"), { timeout: 15000 });
  await page.waitForLoadState("networkidle");
}

async function setFeature(enabled) {
  // Přes UI admina – ověřuje i to, že tlačítko opravdu uloží stav.
  const { context, page } = await newPage(1440, 1000);
  await login(page, ADMIN);
  await page.goto(`${BASE}/admin/klienti/${CLIENT_ID}`, { waitUntil: "networkidle" });
  await page.getByRole("button", { name: "Prémiové funkce" }).click();
  const sw = page.locator(".feature-row .switch input").first();
  await sw.waitFor({ timeout: 10000 });
  const current = await sw.isChecked();
  if (current !== enabled) {
    // Klikáme na přepínač (label), protože knob překrývá samotný checkbox.
    await page.locator(".feature-row .switch").first().click();
    await page.waitForTimeout(1400);
  }
  const after = await sw.isChecked();
  await page.waitForLoadState("networkidle");
  await shot(page, enabled ? "admin-on" : "admin-off");
  const cardText = await page.locator(".feature-row").first().innerText();
  await context.close();
  if (after !== enabled) problems.push(`admin přepínač: očekáváno ${enabled}, je ${after}`);
  return cardText;
}

/* ------------------------------- admin: zapnuto ------------------------------ */
const adminCard = await setFeature(true);
if (!/Zapnuto|Enabled/.test(adminCard)) problems.push("admin karta po zapnutí nehlásí Zapnuto");

/* ------------------------------ portál: zapnuto ----------------------------- */
for (const [width, height] of [[1440, 1000], [390, 844]]) {
  const { context, page } = await newPage(width, height);
  await login(page, CLIENT);

  const navLinks = await page.locator(".sidebar .nav-link").allInnerTexts();
  if (!navLinks.some((text) => text.trim() === "Aktivita")) {
    problems.push(`${width}px: „Aktivita“ chybí v menu při zapnuté funkci`);
  }

  await page.goto(`${BASE}/portal/aktivita`, { waitUntil: "networkidle" });
  await page.waitForTimeout(600);
  await shot(page, `list-${width}`);

  const listOverflow = await overflow(page);
  if (listOverflow.over > 0) problems.push(`${width}px seznam přetéká o ${listOverflow.over}px`);

  const rows = await page.locator("tbody tr").count();
  if (rows === 0) problems.push(`${width}px: seznam je prázdný, i když má klient hovory`);

  // Souhrn nesmí být prázdný a musí být z reálných dat.
  const kpi = await page.locator(".card.kpi .kpi-value").allInnerTexts();
  if (kpi.length !== 4) problems.push(`${width}px: očekávány 4 KPI, nalezeno ${kpi.length}`);

  if (width === 1440) {
    // Filtr výsledku
    await page.selectOption("#activity-outcome", "missed");
    await page.waitForTimeout(900);
    if (!page.url().includes("outcome=missed")) problems.push("filtr výsledku se nepropsal do URL");
    const badges = await page.locator("tbody .badge").allInnerTexts();
    if (badges.some((b) => b.trim() && !b.includes("Nezvednuto"))) {
      problems.push(`filtr výsledku propustil jiné hodnoty: ${badges.join("|")}`);
    }
    await shot(page, "list-filtered");

    // Zrušit filtry
    await page.getByRole("button", { name: "Zrušit filtry" }).click();
    await page.waitForTimeout(900);
    if (page.url().includes("outcome=")) problems.push("„Zrušit filtry“ nevyčistilo URL");

    // Hledání podle čísla
    const firstNumber = (await page.locator("tbody tr").first().locator("td.mono").innerText()).trim();
    await page.fill("#activity-phone", firstNumber.slice(-6));
    await page.press("#activity-phone", "Enter");
    await page.waitForTimeout(900);
    const searched = await page.locator("tbody tr").count();
    if (searched === 0) problems.push(`hledání ${firstNumber} nic nenašlo`);
    if (!page.url().includes("q=")) problems.push("hledání se nepropsalo do URL");
    await page.getByRole("button", { name: "Zrušit filtry" }).click();
    await page.waitForTimeout(900);

    // Paginace – pokud je víc stránek
    const next = page.getByRole("button", { name: /Další/ });
    if (await next.count()) {
      const before = await page.locator("tbody tr").first().innerText();
      await next.first().click();
      await page.waitForTimeout(900);
      const after = await page.locator("tbody tr").first().innerText();
      if (before === after) problems.push("paginace nezměnila obsah stránky");
      if (!page.url().includes("page=2")) problems.push("paginace se nepropsala do URL");
      await page.goBack();
      await page.waitForLoadState("networkidle");
    }

    // Detail
    await page.locator("tbody tr a.btn", { hasText: "Detail" }).first().click();
    await page.waitForURL(/\/portal\/aktivita\/[0-9a-f-]{36}/, { timeout: 10000 });
    await page.waitForLoadState("networkidle");
    await page.waitForTimeout(400);
    await shot(page, "detail");

    const detailOverflow = await overflow(page);
    if (detailOverflow.over > 0) problems.push(`detail přetéká o ${detailOverflow.over}px`);

    const body = await page.locator("main, .content").first().innerText();
    if (!body.includes("Průběh hovoru")) problems.push("detail neobsahuje sekci Průběh hovoru");
    if (!/Není k dispozici/.test(body) && !/Přepis hovoru/.test(body)) {
      problems.push("detail nemá ani chybějící data, ani sekci přepisu");
    }

    // Zpět
    await page.getByRole("link", { name: /Zpět na aktivitu/ }).click();
    await page.waitForURL(/\/portal\/aktivita$/, { timeout: 10000 });
  }

  // Mobil: detail
  if (width === 390) {
    await page.locator("tbody tr a.btn", { hasText: "Detail" }).first().click();
    await page.waitForURL(/\/portal\/aktivita\/[0-9a-f-]{36}/, { timeout: 10000 });
    await page.waitForLoadState("networkidle");
    await page.waitForTimeout(400);
    await shot(page, "detail-390");
    const detailOverflow = await overflow(page);
    if (detailOverflow.over > 0) problems.push(`390px detail přetéká o ${detailOverflow.over}px`);
  }

  await context.close();
}

/* ----------------------------- portál: vypnuto ------------------------------ */
await setFeature(false);

for (const [width, height] of [[1440, 1000], [390, 844]]) {
  const { context, page } = await newPage(width, height);
  await login(page, CLIENT);
  const navLinks = await page.locator(".sidebar .nav-link").allInnerTexts();
  if (navLinks.some((text) => text.trim() === "Aktivita")) {
    problems.push(`${width}px: „Aktivita“ zůstala v menu po vypnutí`);
  }
  await page.goto(`${BASE}/portal/aktivita`, { waitUntil: "networkidle" });
  await page.waitForTimeout(500);
  if (page.url().includes("/portal/aktivita")) problems.push(`${width}px: přímá URL ne přesměrování`);
  await shot(page, `off-${width}`);
  await context.close();
}

/* ------------------------------- přepnuto zpět ------------------------------ */
await setFeature(true);

await browser.close();

console.log(JSON.stringify({ problems, consoleErrors: consoleErrors.slice(0, 10) }, null, 2));
process.exit(problems.length ? 1 : 0);
