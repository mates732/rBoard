/**
 * Vizuální QA klientského portálu.
 *
 * Spustí se proti běžícímu dev serveru (`bun run scripts/dev.ts`, port 3000),
 * přihlásí se jako demo klient a projde všech osm stránek ve dvou šířkách.
 * Pro každou stránku uloží screenshot do `artifacts/qa/` a vypíše metriky:
 * vodorovné přetečení, nadpis, prázdné stavy a chyby v konzoli.
 *
 * Spuštění: `node artifacts/qa/qa.mjs`
 */
import { chromium } from "/opt/freecode-tools/node_modules/playwright/index.mjs";

const BASE = process.env.QA_BASE ?? "http://127.0.0.1:3000";
const EMAIL = process.env.QA_EMAIL ?? "lucie.horakova@dentalcare.cz";
const PASSWORD = process.env.QA_PASSWORD ?? "Klient123!";

const PAGES = [
  ["dashboard", "/portal"],
  ["assistants", "/portal/asistenti"],
  ["calls", "/portal/hovory"],
  ["usage", "/portal/spotreba"],
  ["budget", "/portal/rozpocet"],
  ["billing", "/portal/fakturace"],
  ["notifications", "/portal/notifikace"],
  ["settings", "/portal/nastaveni"],
];

const browser = await chromium.launch({
  executablePath: "/usr/lib/chromium/chromium-headless-shell",
  args: ["--no-sandbox"],
});

const results = [];

for (const [width, tag] of [
  [1440, "desktop"],
  [390, "mobile"],
]) {
  const ctx = await browser.newContext({
    viewport: { width, height: 900 },
    deviceScaleFactor: 1,
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));

  await page.goto(`${BASE}/`, { waitUntil: "networkidle" });
  await page.fill('input[type="email"]', EMAIL);
  await page.fill('input[type="password"]', PASSWORD);
  await page.click('button[type="submit"]');
  await page.waitForURL(/\/portal/, { timeout: 20000 });

  for (const [name, path] of PAGES) {
    await page.goto(BASE + path, { waitUntil: "networkidle" });
    await page.waitForTimeout(600);
    const metrics = await page.evaluate(() => {
      const root = document.documentElement;
      const viewport = root.clientWidth;
      const offenders = [...document.querySelectorAll("body *")]
        .filter((element) => element.getBoundingClientRect().right > viewport + 0.5)
        .filter((element) => element.getBoundingClientRect().width > 40)
        .slice(0, 4)
        .map(
          (element) =>
            element.tagName.toLowerCase() +
            (element.className ? "." + String(element.className).split(" ")[0] : ""),
        );
      return {
        overflowX: root.scrollWidth - root.clientWidth,
        pageHeight: document.body.scrollHeight,
        h1: document.querySelector("h1")?.textContent ?? null,
        lead: document.querySelector(".page-head p")?.textContent ?? null,
        emptyStates: [...document.querySelectorAll(".empty")].map((element) =>
          element.textContent?.trim().replace(/\s+/g, " ").slice(0, 70),
        ),
        navItems: document.querySelectorAll(".sidebar nav a, .sidebar a").length,
        offenders,
      };
    });
    await page.screenshot({
      path: `artifacts/qa/qa-${tag}-${name}.png`,
      fullPage: true,
    });
    results.push({ tag, name, path, ...metrics, errors: errors.splice(0) });
  }
  await ctx.close();
}

await browser.close();

for (const row of results) {
  console.log(
    `${row.tag.padEnd(8)} ${row.name.padEnd(14)} overflow=${String(row.overflowX).padStart(3)}` +
      ` h=${String(row.pageHeight).padStart(5)} nav=${row.navItems}` +
      ` h1=${JSON.stringify(row.h1)}` +
      (row.errors.length ? ` errors=${row.errors.length}` : ""),
  );
  if (row.overflowX > 0) console.log(`  přetečení: ${row.offenders.join(", ")}`);
  if (row.errors.length) console.log(`  konzole: ${row.errors.join(" | ")}`);
}

const bad = results.filter((row) => row.overflowX > 0);
console.log(
  bad.length === 0
    ? `\nOK – všech ${results.length} zobrazení bez vodorovného přetečení.`
    : `\nPOZOR – ${bad.length} z ${results.length} zobrazení přetéká.`,
);
process.exit(bad.length === 0 ? 0 : 1);
