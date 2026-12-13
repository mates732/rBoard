/**
 * Demo seed pro rBoard FÁZI 1.
 * Všechna vygenerovaná data mají data_origin = 'mock', takže je UI i API
 * dokážou odlišit od produkčních záznamů. Seed je idempotentní.
 */
import { randomUUID } from "node:crypto";
import { hashPassword } from "./password";
import { authPool } from "./db";

let seedState = 20260101;
function rand() {
  seedState = (seedState * 1664525 + 1013904223) % 4294967296;
  return seedState / 4294967296;
}
const pick = <T,>(items: T[]) => items[Math.floor(rand() * items.length)];
const int = (min: number, max: number) => Math.floor(min + rand() * (max - min + 1));

type ClientSeed = {
  key: string;
  company: string;
  contact: string;
  email: string;
  phone: string;
  ico: string;
  street: string;
  city: string;
  zip: string;
  status: "trial" | "active" | "paused" | "ended";
  billing: "subscription" | "prepaid";
  fee: number;
  included: number;
  overage: number;
  credit: number;
  callsPerDay: number;
  minutesPerCall: number;
  smsPerDay: number;
  assistants: { name: string; number: string; status: string; config: Record<string, unknown> }[];
  services: { kind: string; name: string; price: number }[];
};

const CLIENTS: ClientSeed[] = [
  {
    key: "autoservis",
    company: "Novák Auto s.r.o.",
    contact: "Petr Novák",
    email: "petr.novak@novakauto.cz",
    phone: "+420 777 210 440",
    ico: "27481235",
    street: "Průmyslová 1421/8",
    city: "Brno",
    zip: "616 00",
    status: "active",
    billing: "subscription",
    fee: 4900,
    included: 700,
    overage: 4.9,
    credit: 0,
    callsPerDay: 7,
    minutesPerCall: 2.4,
    smsPerDay: 5,
    assistants: [
      { name: "Servisní linka", number: "+420 530 512 118", status: "active", config: { voice: "Klára", language: "cs-CZ", hours: "Po–Pá 7:00–18:00", transferNumber: "+420 777 210 440" } },
      { name: "Objednávky pneumatik", number: "+420 530 512 119", status: "active", config: { voice: "Martin", language: "cs-CZ", hours: "Po–So 8:00–16:00" } },
      { name: "Pobočka Olomouc", number: "+420 585 110 902", status: "paused", config: { voice: "Klára", language: "cs-CZ", hours: "Po–Pá 8:00–17:00" } },
    ],
    services: [
      { kind: "voice", name: "Virtuální asistent – hlas", price: 2900 },
      { kind: "sms", name: "SMS brána", price: 190 },
      { kind: "number", name: "3 telefonní čísla", price: 300 },
    ],
  },
  {
    key: "dental",
    company: "DentalCare Praha s.r.o.",
    contact: "MUDr. Lucie Horáková",
    email: "lucie.horakova@dentalcare.cz",
    phone: "+420 602 884 190",
    ico: "04821977",
    street: "Vinohradská 1789/3",
    city: "Praha 2",
    zip: "120 00",
    status: "active",
    billing: "subscription",
    fee: 6900,
    included: 900,
    overage: 5.4,
    credit: 0,
    callsPerDay: 9,
    minutesPerCall: 2.1,
    smsPerDay: 11,
    assistants: [
      { name: "Recepce Vinohrady", number: "+420 222 518 640", status: "active", config: { voice: "Tereza", language: "cs-CZ", hours: "Po–Čt 8:00–19:00, Pá 8:00–14:00" } },
      { name: "Recepce Karlín", number: "+420 222 518 641", status: "active", config: { voice: "Tereza", language: "cs-CZ", hours: "Po–Pá 8:00–17:00" } },
      { name: "Připomínky termínů", number: "+420 222 518 642", status: "error", config: { voice: "Tereza", language: "cs-CZ", hours: "24/7", error: "Webhook pro kalendář neodpovídá (503)" } },
    ],
    services: [
      { kind: "voice", name: "Virtuální asistent – hlas", price: 3900 },
      { kind: "sms", name: "SMS brána", price: 290 },
      { kind: "integration", name: "Napojení na kalendář", price: 500 },
      { kind: "email", name: "E-mailová upozornění", price: 0 },
    ],
  },
  {
    key: "pekarna",
    company: "Pekařství U Houdků",
    contact: "Jana Houdková",
    email: "jana@u-houdku.cz",
    phone: "+420 723 118 662",
    ico: "61234598",
    street: "Nádražní 22",
    city: "Plzeň",
    zip: "301 00",
    status: "active",
    billing: "prepaid",
    fee: 0,
    included: 0,
    overage: 3.9,
    credit: 420,
    callsPerDay: 4,
    minutesPerCall: 1.7,
    smsPerDay: 3,
    assistants: [
      { name: "Objednávky dortů", number: "+420 373 220 118", status: "active", config: { voice: "Klára", language: "cs-CZ", hours: "Po–So 6:00–15:00" } },
    ],
    services: [
      { kind: "voice", name: "Virtuální asistent – hlas", price: 0 },
      { kind: "sms", name: "SMS brána", price: 0 },
    ],
  },
  {
    key: "fitline",
    company: "FitLine Studio s.r.o.",
    contact: "Martin Doležal",
    email: "martin@fitline.cz",
    phone: "+420 605 771 208",
    ico: "19047721",
    street: "Lidická 890/14",
    city: "Brno",
    zip: "602 00",
    status: "active",
    billing: "subscription",
    fee: 3900,
    included: 500,
    overage: 4.6,
    credit: 0,
    callsPerDay: 5,
    minutesPerCall: 2.0,
    smsPerDay: 8,
    assistants: [
      { name: "Rezervace lekcí", number: "+420 541 620 330", status: "active", config: { voice: "Martin", language: "cs-CZ", hours: "Po–Pá 6:00–21:00" } },
      { name: "Info k permanentkám", number: "+420 541 620 331", status: "inactive", config: { voice: "Klára", language: "cs-CZ", hours: "Po–Pá 9:00–18:00" } },
    ],
    services: [
      { kind: "voice", name: "Virtuální asistent – hlas", price: 2400 },
      { kind: "whatsapp", name: "WhatsApp notifikace", price: 300 },
      { kind: "integration", name: "Napojení na rezervační systém", price: 300 },
    ],
  },
  {
    key: "advokat",
    company: "Dvořák & Partneři, advokátní kancelář",
    contact: "JUDr. Ondřej Dvořák",
    email: "dvorak@ak-dvorak.cz",
    phone: "+420 224 916 772",
    ico: "25731908",
    street: "Opletalova 1284/37",
    city: "Praha 1",
    zip: "110 00",
    status: "active",
    billing: "prepaid",
    fee: 0,
    included: 0,
    overage: 11.9,
    credit: 38,
    callsPerDay: 2,
    minutesPerCall: 3.4,
    smsPerDay: 2,
    assistants: [
      { name: "Kancelář – první kontakt", number: "+420 226 205 118", status: "active", config: { voice: "Tereza", language: "cs-CZ", hours: "Po–Pá 8:00–17:00", transferNumber: "+420 224 916 772" } },
    ],
    services: [
      { kind: "voice", name: "Virtuální asistent – hlas", price: 0 },
      { kind: "number", name: "Prémiové číslo", price: 0 },
    ],
  },
  {
    key: "vodo",
    company: "Vodoinstalace Marek",
    contact: "Jiří Marek",
    email: "jiri@vodoinstalace-marek.cz",
    phone: "+420 776 300 214",
    ico: "73102945",
    street: "Dlouhá 158",
    city: "Ostrava",
    zip: "702 00",
    status: "paused",
    billing: "prepaid",
    fee: 0,
    included: 0,
    overage: 4.2,
    credit: 0,
    callsPerDay: 3,
    minutesPerCall: 1.9,
    smsPerDay: 2,
    assistants: [
      { name: "Havarijní linka", number: "+420 596 118 204", status: "paused", config: { voice: "Martin", language: "cs-CZ", hours: "24/7" } },
    ],
    services: [{ kind: "voice", name: "Virtuální asistent – hlas", price: 0 }],
  },
];

const SUMMARIES = [
  "Zákazník chce objednat diagnostiku na příští týden.",
  "Dotaz na cenu a dostupnost služby, předáno na recepci.",
  "Objednávka termínu potvrzena, zákazník informován SMS.",
  "Hovor vyřízen asistentem bez předání.",
  "Zákazník se ptá na otevírací dobu, odpovězeno.",
  "Poptávka mimo pracovní dobu, vytvořena zpětná vazba.",
  "Reklamace – předáno majiteli k řešení.",
  "Změna termínu, zapsáno do kalendáře.",
];

const CALLERS = ["+420 601 224 883", "+420 731 990 142", "+420 777 315 908", "+420 604 118 274", "+420 723 448 019", "+420 608 552 731"];

function monthStart(offset: number) {
  const d = new Date();
  d.setUTCDate(1);
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCMonth(d.getUTCMonth() + offset);
  return d;
}
function addDays(d: Date, days: number) {
  const copy = new Date(d);
  copy.setUTCDate(copy.getUTCDate() + days);
  return copy;
}
const isoDate = (d: Date) => d.toISOString().slice(0, 10);
const isoTime = (d: Date) => d.toISOString();

async function resetDemo() {
  await authPool.query("BEGIN");
  await authPool.query(`TRUNCATE audit_log, notifications, payments, invoices, operating_costs,
    usage_limits, usage_events, calls, client_services, assistants, sessions, users, clients CASCADE`);
  await authPool.query("COMMIT");
}

/**
 * Ukázkové odchozí hovory pro jednoho demo klienta.
 *
 * Záměrně jen `mock`: hovory nikdy nevzniknou jako reálné volání, nemají
 * `call_id` ani `usage_events`, takže se nepočítají do rozpočtu. Dvojice
 * (klient, idempotency klíč) drží opakované spuštění bez duplicit.
 *
 * Funkce je veřejná, aby ji mohl použít i `scripts/seed-outbound-demo.ts`
 * nad existující databází – bez `TRUNCATE` a bez mazání demo dat.
 */
export async function seedOutboundDemoForClient(
  clientId: string,
  options: { businessPhone: string; contactName?: string },
): Promise<void> {
  await authPool.query(
    `INSERT INTO client_features (client_id, feature_key, enabled)
     VALUES ($1, 'outbound_calls', true)
     ON CONFLICT (client_id, feature_key) DO UPDATE SET enabled = EXCLUDED.enabled`,
    [clientId],
  );

  const contactName = options.contactName?.trim() || "Petra Svobodová";
  const completed = await authPool.query<{ id: string }>(
    `INSERT INTO outbound_calls
       (client_id, assistant_id, recipient_phone, contact_name, purpose, business_phone,
        status, outcome, duration_seconds, attempts, provider, provider_call_id,
        simulation_scenario, data_origin, idempotency_key,
        created_at, updated_at, started_at, answered_at, ended_at)
     VALUES ($1, (SELECT id FROM assistants WHERE client_id = $1 ORDER BY created_at LIMIT 1),
             '+420 605 118 447', $3,
             'Potvrzení rezervace na čtvrtek', $2,
             'completed', 'answered', 132, 1, 'simulator', $5, 'completed', 'mock', $4,
             now() - interval '3 days', now() - interval '3 days',
             now() - interval '3 days', now() - interval '3 days', now() - interval '3 days')
     ON CONFLICT (client_id, idempotency_key) DO NOTHING
     RETURNING id`,
    [
      clientId,
      options.businessPhone,
      contactName,
      `seed-oc-${clientId.slice(0, 8)}-done`,
      `sim_oc_seed_${clientId.slice(0, 8)}_done`,
    ],
  );
  if (completed.rows[0]) {
    const steps: [string, string, number][] = [
      ["queued", "Hovor zařazen do fronty.", 6],
      ["initiated", "Hovor se zahajuje.", 5],
      ["ringing", "Vyvolávání u příjemce.", 5],
      ["answered", "Volaný zvedl telefon.", 4],
      ["completed", "Hovor ukončen.", 3],
    ];
    for (const [status, note, hoursAgo] of steps) {
      await authPool.query(
        `INSERT INTO outbound_call_events (call_id, client_id, status, note, actor, created_at)
         VALUES ($1,$2,$3,$4,'admin', now() - ($5 || ' hours')::interval)`,
        [completed.rows[0].id, clientId, status, note, String(hoursAgo)],
      );
    }
  }

  const missed = await authPool.query<{ id: string }>(
    `INSERT INTO outbound_calls
       (client_id, assistant_id, recipient_phone, contact_name, purpose, business_phone,
        status, outcome, duration_seconds, attempts, provider, provider_call_id,
        simulation_scenario, data_origin, idempotency_key,
        created_at, updated_at, started_at, ended_at)
     VALUES ($1, (SELECT id FROM assistants WHERE client_id = $1 ORDER BY created_at LIMIT 1),
             '+420 731 220 905', 'Tomáš Král',
             'Připomenutí schůzky', $2,
             'no_answer', 'missed', 0, 1, 'simulator', $4, 'no_answer', 'mock', $3,
             now() - interval '1 day', now() - interval '1 day',
             now() - interval '1 day', now() - interval '1 day')
     ON CONFLICT (client_id, idempotency_key) DO NOTHING
     RETURNING id`,
    [
      clientId,
      options.businessPhone,
      `seed-oc-${clientId.slice(0, 8)}-miss`,
      `sim_oc_seed_${clientId.slice(0, 8)}_miss`,
    ],
  );
  if (missed.rows[0]) {
    const steps: [string, string, number][] = [
      ["queued", "Hovor zařazen do fronty.", 24],
      ["initiated", "Hovor se zahajuje.", 24],
      ["ringing", "Vyvolávání u příjemce.", 24],
      ["no_answer", "Volaný nezvedl telefon.", 24],
    ];
    for (const [status, note, hoursAgo] of steps) {
      await authPool.query(
        `INSERT INTO outbound_call_events (call_id, client_id, status, note, actor, created_at)
         VALUES ($1,$2,$3,$4,'admin', now() - ($5 || ' hours')::interval)`,
        [missed.rows[0].id, clientId, status, note, String(hoursAgo)],
      );
    }
  }
}

/**
 * Doplní ukázkové odchozí hovory všem demo klientům s hlasovou službou.
 *
 * Nesahá na existující data – jen zapne přepínač a přidá dva hovory, pokud
 * tam ještě nejsou. Díky tomu jde ukázku doplnit i do dřív seedované databáze.
 */
export async function seedOutboundDemo(): Promise<number> {
  const { rows } = await authPool.query<{
    id: string;
    phone: string;
    contact_name: string;
  }>(
    `SELECT c.id, c.phone, c.contact_name
       FROM clients c
      WHERE c.data_origin = 'mock'
        AND c.status <> 'archived'
        AND EXISTS (
          SELECT 1 FROM client_services s
           WHERE s.client_id = c.id AND s.kind = 'voice'
        )
      ORDER BY c.company_name`,
  );
  for (const row of rows) {
    await seedOutboundDemoForClient(row.id, {
      businessPhone: row.phone.replace(/\s/g, ""),
      contactName: row.contact_name,
    });
  }
  return rows.length;
}

export async function seed({ force = false }: { force?: boolean } = {}) {
  const { rows } = await authPool.query<{ value: string }>(`SELECT value FROM app_meta WHERE key = 'seed_version'`);
  if (rows[0]?.value === "phase1-v3" && !force) return { seeded: false };
  if (force) await resetDemo();
  if (!force && rows.length) return { seeded: false };

  const adminPass = await hashPassword("Admin123!");
  const clientPass = await hashPassword("Klient123!");
  const adminId = randomUUID();
  await authPool.query(
    `INSERT INTO users (id, email, password_hash, name, role) VALUES ($1,$2,$3,$4,'admin')`,
    [adminId, "majitel@recepce.tech", adminPass, "Marek Šimek"],
  );

  const now = new Date();
  const months = 6;

  for (const seedClient of CLIENTS) {
    const clientId = randomUUID();
    await authPool.query(
      `INSERT INTO clients (id, company_name, contact_name, email, phone, ico, street, city, zip,
         status, billing_model, monthly_fee_czk, included_minutes, overage_rate_czk, credit_balance_czk,
         credit_threshold_pct, notes, created_at, data_origin)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,20,$16,$17,'mock')`,
      [
        clientId, seedClient.company, seedClient.contact, seedClient.email, seedClient.phone,
        seedClient.ico, seedClient.street, seedClient.city, seedClient.zip, seedClient.status,
        seedClient.billing, seedClient.fee, seedClient.included, seedClient.overage, seedClient.credit,
        seedClient.key === "dental" ? "Klient od 2024. Preferuje komunikaci e-mailem." : null,
        addDays(now, -int(120, 900)),
      ],
    );

    await authPool.query(
      `INSERT INTO users (email, password_hash, name, role, client_id)
       VALUES ($1,$2,$3,'client',$4)`,
      [seedClient.email, clientPass, seedClient.contact, clientId],
    );

    const assistantIds: string[] = [];
    for (const assistant of seedClient.assistants) {
      const id = randomUUID();
      assistantIds.push(id);
      await authPool.query(
        `INSERT INTO assistants (id, client_id, name, provider, external_id, phone_number, status, config, data_origin, created_at)
         VALUES ($1,$2,$3,'vapi',$4,$5,$6,$7,'mock',$8)`,
        [id, clientId, assistant.name, `mock-asst-${id.slice(0, 8)}`, assistant.number, assistant.status, assistant.config, addDays(now, -int(30, 500))],
      );
    }

    for (const service of seedClient.services) {
      await authPool.query(
        `INSERT INTO client_services (client_id, kind, name, monthly_price_czk, activated_at, data_origin)
         VALUES ($1,$2,$3,$4,$5,'mock')`,
        [clientId, service.kind, service.name, service.price, addDays(now, -int(30, 400))],
      );
    }

    // Demo klient se zapnutou SMS službou dostane i přepínač funkce. Služba je
    // `mock`, takže `configured` zůstává false a v produkci by se SMS
    // nezobrazila. V neprodukčním prostředí se tím otevře simulační režim.
    if (seedClient.services.some((service) => service.kind === "whatsapp")) {
      // Activity Center zapínáme spolu s WhatsApp: bez něj by ukázkové vlákno
      // v přehledu interakcí nebylo vidět a integrace by se nedala prohlédnout.
      await authPool.query(
        `INSERT INTO client_features (client_id, feature_key, enabled)
         VALUES ($1, 'whatsapp', true), ($1, 'activity_center', true)
         ON CONFLICT (client_id, feature_key) DO UPDATE SET enabled = EXCLUDED.enabled`,
        [clientId],
      );

      // Ukázková konverzace, aby demo hned ukázalo vlákno i v portálu.
      const contact = seedClient.services.some((service) => service.kind === "sms")
        ? "+420 605 111 222"
        : "+420 605 333 444";
      const conversation = await authPool.query<{ id: string }>(
        `INSERT INTO whatsapp_conversations
           (client_id, assistant_id, contact_phone, contact_name, business_phone,
            status, unread_count, data_origin, simulation_scenario,
            created_at, updated_at, last_message_at, last_inbound_at)
         VALUES ($1, (SELECT id FROM assistants WHERE client_id = $1 ORDER BY created_at LIMIT 1),
                 $2, 'Jana Nováková', $3, 'open', 1, 'mock', 'delivered',
                 now() - interval '2 days', now() - interval '1 hour',
                 now() - interval '1 hour', now() - interval '1 hour')
         ON CONFLICT (client_id, contact_phone) DO NOTHING
         RETURNING id`,
        [clientId, contact, seedClient.phone.replace(/\s/g, "")],
      );
      if (conversation.rows[0]) {
        const rows: [string, string, string, number][] = [
          ["outbound", "Dobrý den, paní Nováková, potvrzuji zítřejší termín v 9:00.", "delivered", 7],
          ["inbound", "Děkuji, přijdu. Můžu vzít i syna?", "received", 6],
          ["outbound", "Samozřejmě, přidejte ho k termínu. Těšíme se.", "read", 5],
          ["inbound", "Super, díky moc!", "received", 1],
        ];
        for (const [direction, body, status, hoursAgo] of rows) {
          await authPool.query(
            `INSERT INTO whatsapp_messages
               (conversation_id, client_id, direction, body, status, idempotency_key,
                provider, provider_message_id, attempts, simulation_scenario, data_origin,
                created_at, sent_at, delivered_at, read_at)
             VALUES ($1,$2,$3,$4,$5,$6,'simulator',$7,1,'delivered','mock',
                     now() - ($8 || ' hours')::interval,
                     CASE WHEN $3 = 'outbound' THEN now() - ($8 || ' hours')::interval END,
                     CASE WHEN $5 IN ('delivered','read') THEN now() - ($8 || ' hours')::interval END,
                     CASE WHEN $5 = 'read' THEN now() - ($8 || ' hours')::interval END)`,
            [
              conversation.rows[0].id,
              clientId,
              direction,
              body,
              status,
              `seed-wa-${conversation.rows[0].id.slice(0, 8)}-${hoursAgo}`,
              `sim_wa_seed_${conversation.rows[0].id.slice(0, 8)}_${hoursAgo}`,
              String(hoursAgo),
            ],
          );
        }
      }
    }

    if (seedClient.services.some((service) => service.kind === "sms")) {
      await authPool.query(
        `INSERT INTO client_features (client_id, feature_key, enabled)
         VALUES ($1, 'sms', true)
         ON CONFLICT (client_id, feature_key) DO UPDATE SET enabled = EXCLUDED.enabled`,
        [clientId],
      );
    }

    // Odchozí hovory: každý demo klient s hlasovou službou dostane přepínač
    // a dva ukázkové hovory. Sdílí se to se samostatným doplňovacím skriptem,
    // aby existující demo databáze nemusela kvůli ukázce mazat data.
    if (seedClient.services.some((service) => service.kind === "voice")) {
      await seedOutboundDemoForClient(clientId, {
        businessPhone: seedClient.phone.replace(/\s/g, ""),
        contactName: seedClient.contact,
      });
    }

    // Limity a spotřeba po měsících
    const monthlyMinutes: number[] = [];
    for (let m = months - 1; m >= 0; m--) {
      const start = monthStart(-m);
      const daysInMonth = m === 0 ? now.getUTCDate() : new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0)).getUTCDate();
      let minutesTotal = 0;
      let smsTotal = 0;

      for (let day = 0; day < daysInMonth; day++) {
        const date = addDays(start, day);
        const weekend = [0, 6].includes(date.getUTCDay());
        const callsToday = Math.max(0, Math.round((seedClient.callsPerDay * (weekend ? 0.15 : 1) * (0.7 + rand() * 0.7)) / 1));
        for (let c = 0; c < callsToday; c++) {
          const duration = Math.max(35, Math.round(seedClient.minutesPerCall * 60 * (0.55 + rand() * 0.9)));
          minutesTotal += duration / 60;
          const started = new Date(date);
          started.setUTCHours(int(7, 18), int(0, 59), 0, 0);
          const outcome = rand() < 0.08 ? "missed" : rand() < 0.25 ? "transferred" : rand() < 0.1 ? "voicemail" : "answered";
          await authPool.query(
            `INSERT INTO calls (client_id, assistant_id, external_id, caller_number, direction, started_at,
               duration_seconds, outcome, summary, data_origin)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'mock')`,
            [
              clientId, assistantIds[c % assistantIds.length], `mock-call-${clientId}-${isoDate(date)}-${c}`,
              pick(CALLERS), "inbound", isoTime(started), outcome === "missed" ? 0 : duration, outcome,
              outcome === "missed" ? null : pick(SUMMARIES),
            ],
          );
        }

        if (seedClient.smsPerDay > 0) {
          const smsToday = Math.max(0, Math.round(seedClient.smsPerDay * (weekend ? 0.1 : 1) * (0.6 + rand() * 0.8)));
          smsTotal += smsToday;
          if (smsToday > 0) {
            const at = new Date(date);
            at.setUTCHours(int(8, 17), int(0, 59), 0, 0);
            await authPool.query(
              `INSERT INTO usage_events (client_id, service, event_type, quantity, unit, occurred_at, external_id,
                 unit_price_czk, cost_czk, amount_czk, data_origin, metadata)
               VALUES ($1,'sms','sms_sent',$2,'message',$3,$4,1.2,0.55,$5,'mock',$6)`,
              [
                clientId, smsToday, isoTime(at), `mock:sms:${clientId}:${isoDate(date)}`,
                Math.round(smsToday * 1.2 * 100) / 100,
                JSON.stringify({ direction: "outbound", note: "Agregace denních zpráv (demo)" }),
              ],
            );
          }
        }
      }

      minutesTotal = Math.round(minutesTotal * 10) / 10;
      monthlyMinutes.push(minutesTotal);
      const at = addDays(start, Math.min(daysInMonth - 1, 27));
      at.setUTCHours(20, 0, 0, 0);
      await authPool.query(
        `INSERT INTO usage_events (client_id, service, event_type, quantity, unit, occurred_at, external_id,
           unit_price_czk, cost_czk, amount_czk, data_origin, metadata)
         VALUES ($1,'vapi','voice_minutes',$2,'minute',$3,$4,5.9,2.1,$5,'mock',$6)`,
        [
          clientId, minutesTotal, isoTime(at), `mock:vapi:${clientId}:${isoDate(start)}`,
          Math.round(minutesTotal * 5.9 * 100) / 100,
          JSON.stringify({ period: isoDate(start).slice(0, 7), note: "Agregace měsíční spotřeby (demo)" }),
        ],
      );

      // Faktura za uzavřené měsíce
      if (m > 0 && seedClient.billing === "subscription") {
        const overageMinutes = Math.max(0, minutesTotal - seedClient.included);
        const overageAmount = Math.round(overageMinutes * seedClient.overage * 100) / 100;
        const subtotal = seedClient.fee + overageAmount;
        const items = [
          { label: `Měsíční paušál ${isoDate(start).slice(0, 7)}`, quantity: 1, unitPrice: seedClient.fee, amount: seedClient.fee },
        ];
        if (overageAmount > 0) {
          items.push({
            label: `Nadlimitní minuty (${Math.round(overageMinutes)} min × ${seedClient.overage} Kč)`,
            quantity: Math.round(overageMinutes),
            unitPrice: seedClient.overage,
            amount: overageAmount,
          });
        }
        const status = m === 1 ? (rand() < 0.5 ? "due" : "overdue") : "paid";
        const issued = addDays(start, daysInMonth - 1);
        await authPool.query(
          `INSERT INTO invoices (client_id, number, period_start, period_end, issued_at, due_at, amount_czk, status, items, paid_at, data_origin)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'mock')`,
          [
            clientId,
            `RF-${issued.getUTCFullYear()}${String(issued.getUTCMonth() + 1).padStart(2, "0")}-${seedClient.key.slice(0, 3).toUpperCase()}`,
            isoDate(start), isoDate(addDays(start, daysInMonth - 1)), isoDate(issued), isoDate(addDays(issued, 14)),
            subtotal, status, JSON.stringify(items), status === "paid" ? isoDate(addDays(issued, int(2, 12))) : null,
          ],
        );
        if (status === "paid") {
          await authPool.query(
            `INSERT INTO payments (client_id, amount_czk, method, reference, paid_at, data_origin)
             VALUES ($1,$2,$3,$4,$5,'mock')`,
            [clientId, subtotal, rand() < 0.8 ? "bank" : "card", `Faktura RF-${issued.getUTCFullYear()}${String(issued.getUTCMonth() + 1).padStart(2, "0")}`, isoDate(addDays(issued, int(2, 12)))],
          );
        }
      }
    }

    const limitMinutes = seedClient.key === "dental" ? 900 : seedClient.included || 400;
    await authPool.query(
      `INSERT INTO usage_limits (client_id, service, unit, included_quantity) VALUES ($1,'vapi','minute',$2)`,
      [clientId, limitMinutes],
    );
    await authPool.query(
      `INSERT INTO usage_limits (client_id, service, unit, included_quantity) VALUES ($1,'sms','message',$2)`,
      [clientId, Math.max(200, seedClient.smsPerDay * 30)],
    );

    // Upozornění pro klienta
    const currentMinutes = monthlyMinutes[monthlyMinutes.length - 1];
    const pct = limitMinutes ? Math.round((currentMinutes / limitMinutes) * 100) : 0;
    if (pct >= 75) {
      await authPool.query(
        `INSERT INTO notifications (audience, client_id, type, severity, title, body, link, created_at, data_origin)
         VALUES ('admin',$1,'limit','${pct >= 100 ? "critical" : "warning"}',$2,$3,$4,now() - interval '3 hours','mock')`,
        [
          clientId,
          pct >= 100 ? `Limit hlasových minut vyčerpán – ${seedClient.company}` : `Spotřeba na ${pct} % limitu – ${seedClient.company}`,
          `Aktuální období: ${Math.round(currentMinutes)} z ${limitMinutes} minut.`,
          `/admin/klienti/${clientId}`,
        ],
      );
      await authPool.query(
        `INSERT INTO notifications (audience, client_id, type, severity, title, body, link, created_at, data_origin)
         VALUES ('client',$1,'limit','${pct >= 100 ? "critical" : "warning"}',$2,$3,$4,now() - interval '3 hours','mock')`,
        [
          clientId,
          pct >= 100 ? "Vyčerpali jste zahrnuté minuty" : "Blížíte se limitu hlasových minut",
          `V tomto období jste využili ${pct} % zahrnutých minut.`,
          "/portal/spotreba",
        ],
      );
    }
    if (seedClient.status === "paused") {
      await authPool.query(
        `INSERT INTO notifications (audience, client_id, type, severity, title, body, link, created_at, data_origin)
         VALUES ('client',$1,'service','info','Služba je pozastavena',$2,'/portal/nastaveni',now() - interval '2 days','mock')`,
        [clientId, "Asistenti jsou dočasně pozastaveni. Kontaktujte nás pro obnovení služby."],
      );
    }
    if (seedClient.key === "dental") {
      await authPool.query(
        `INSERT INTO notifications (audience, client_id, type, severity, title, body, link, created_at, data_origin)
         VALUES ('admin',$1,'assistant_error','critical','Chyba asistenta: Připomínky termínů',$2,$3,now() - interval '40 minutes','mock')`,
        [clientId, "Webhook pro kalendář vrací 503. Asistent neodesílá potvrzení.", `/admin/asistenti`],
      );
      await authPool.query(
        `INSERT INTO notifications (audience, client_id, type, severity, title, body, link, created_at, data_origin)
         VALUES ('client',$1,'invoice','info','Nová faktura je k dispozici',$2,'/portal/fakturace',now() - interval '1 day','mock')`,
        [clientId, "Za uplynulé období jsme vystavili fakturu. Najdete ji v sekci Fakturace."],
      );
    }
    if (seedClient.billing === "prepaid" && seedClient.credit < 100) {
      await authPool.query(
        `INSERT INTO notifications (audience, client_id, type, severity, title, body, link, created_at, data_origin)
         VALUES ('client',$1,'credit','critical','Nízký zůstatek kreditu',$2,'/portal/fakturace',now() - interval '5 hours','mock')`,
        [clientId, `Na kreditu zbývá ${seedClient.credit} Kč. Po vyčerpání budou asistenti pozastaveni.`],
      );
      await authPool.query(
        `INSERT INTO notifications (audience, client_id, type, severity, title, body, link, created_at, data_origin)
         VALUES ('admin',$1,'credit','warning','Kredit téměř vyčerpán – ' || $2,$3,$4,now() - interval '5 hours','mock')`,
        [clientId, seedClient.company, `Zůstatek ${seedClient.credit} Kč. Zvažte upozornění klienta.`, `/admin/klienti/${clientId}`],
      );
    }
  }

  const costRows = [
    ["Vapi – hlasové minuty", "voice", 18400],
    ["SMS provider", "messaging", 3100],
    ["Čísla a SIP trunk", "telecom", 2400],
    ["Hosting a infrastruktura", "infra", 1950],
    ["Nástroje a licence", "software", 2680],
  ] as const;
  for (const offset of [0, -1, -2]) {
    for (const [label, category, amount] of costRows) {
      await authPool.query(
        `INSERT INTO operating_costs (label, category, amount_czk, period_month, data_origin)
         VALUES ($1,$2,$3,$4,'mock')`,
        [label, category, amount, isoDate(monthStart(offset))],
      );
    }
  }

  await authPool.query(
    `INSERT INTO audit_log (actor_user_id, actor_email, action, entity_type, entity_id, client_id, changes, created_at)
     VALUES
      ($1,'majitel@recepce.tech','client.created','client',(SELECT id FROM clients WHERE company_name='DentalCare Praha s.r.o.'),(SELECT id FROM clients WHERE company_name='DentalCare Praha s.r.o.'),'{"company_name":"DentalCare Praha s.r.o."}',now() - interval '9 days'),
      ($1,'majitel@recepce.tech','assistant.status_changed','assistant',(SELECT id FROM assistants WHERE name='Připomínky termínů'),(SELECT id FROM clients WHERE company_name='DentalCare Praha s.r.o.'),'{"from":"active","to":"error"}',now() - interval '40 minutes'),
      ($1,'majitel@recepce.tech','client.tariff_changed','client',(SELECT id FROM clients WHERE company_name='Novák Auto s.r.o.'),(SELECT id FROM clients WHERE company_name='Novák Auto s.r.o.'),'{"monthly_fee_czk":{"from":3900,"to":4900}}',now() - interval '4 days'),
      ($1,'majitel@recepce.tech','client.credit_topped_up','client',(SELECT id FROM clients WHERE company_name='Pekařství U Houdků'),(SELECT id FROM clients WHERE company_name='Pekařství U Houdků'),'{"amount_czk":500,"balance_after":420}',now() - interval '2 days')`,
    [adminId],
  );

  await authPool.query(
    `INSERT INTO app_meta (key, value) VALUES ('seed_version','phase1-v3')
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
  );
  return { seeded: true };
}

if (import.meta.main) {
  const force = process.argv.includes("--force");
  seed({ force })
    .then((r) => {
      console.log(r.seeded ? "✓ demo data vytvořena" : "• demo data již existují (použij --force)");
      return authPool.end();
    })
    .catch(async (error) => {
      console.error(error);
      await authPool.end();
      process.exit(1);
    });
}
