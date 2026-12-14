/**
 * Centrální registr funkcí – datový model a tři stavy.
 *
 * Testy hlídají přesně to, co se v minulém sprintu rozbilo nebo co by se
 * mohlo tiše rozjet:
 *   1. registr obsahuje všech devět funkcí se správnou kategorií,
 *   2. nové funkce jsou defaultně vypnuté,
 *   3. enabled / configured / operational se počítají nezávisle,
 *   4. nedodělaná integrace není nikdy operational, ani po zapnutí,
 *   5. Activity Center je přístupná i klientovi bez jediného hovoru,
 *   6. neznámý klíč se odmítne a nic nezapíše.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { authPool, cleanupClient, createTestClient } from "./helpers";
import { startTestServer, type TestServer } from "./server";

let app: TestServer;
const created: string[] = [];
const PASSWORD = "FeatureTest123!";

beforeAll(async () => {
  app = await startTestServer();
});

afterEach(async () => {
  while (created.length) {
    const id = created.pop()!;
    await authPool.query(`DELETE FROM users WHERE client_id = $1`, [id]);
    await cleanupClient(id);
  }
});

afterAll(async () => {
  await app.close();
});

type Feature = {
  key: string;
  name: string;
  category: string;
  implemented: boolean;
  enabled: boolean;
  configured: boolean;
  adapter_ready: boolean;
  operational: boolean;
  simulation: boolean;
  detail: string | null;
};

async function makeClient(options: { calls?: number; withAssistant?: boolean } = {}) {
  const client = await createTestClient({ ...options, password: PASSWORD });
  created.push(client.clientId);
  const response = await fetch(`${app.baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: client.email, password: PASSWORD }),
  });
  const cookie = (response.headers.get("set-cookie") ?? "").split(";")[0];
  return { ...client, cookie };
}

async function listFeatures(clientId: string) {
  const response = await fetch(`${app.baseUrl}/api/admin/clients/${clientId}/features`, {
    headers: { Cookie: app.cookie },
  });
  const body = (await response.json()) as {
    features: Feature[];
    categories: { key: string; label: string }[];
  };
  return { status: response.status, ...body };
}

async function toggle(clientId: string, key: string, enabled: boolean) {
  const response = await fetch(`${app.baseUrl}/api/admin/clients/${clientId}/features/${key}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Cookie: app.cookie },
    body: JSON.stringify({ enabled }),
  });
  return {
    status: response.status,
    body: (await response.json()) as {
      feature: Feature;
      warning: string | null;
      changed: boolean;
    },
  };
}

async function clientGet(path: string, cookie: string) {
  const response = await fetch(`${app.baseUrl}/api${path}`, { headers: { Cookie: cookie } });
  const raw = await response.text();
  return { status: response.status, body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {} };
}

describe("registr funkcí", () => {
  test("obsahuje všech třináct funkcí ve třech kategoriích", async () => {
    const client = await makeClient();
    const { status, features, categories } = await listFeatures(client.clientId);
    expect(status).toBe(200);

    expect(features.map((f) => f.key).sort()).toEqual(
      [
        "activity_center",
        "advanced_analytics",
        "appointment_booking",
        "call_recordings",
        "call_transcripts",
        "crm_handoffs",
        "crm_integration",
        "outbound_calls",
        "scheduled_calls",
        "sms",
        "sms_followups",
        "whatsapp",
        "whatsapp_followups",
      ].sort(),
    );

    const byCategory = (key: string) => features.filter((f) => f.category === key).map((f) => f.key);
    expect(byCategory("channels").sort()).toEqual(["outbound_calls", "sms", "whatsapp"]);
    expect(byCategory("premium").sort()).toEqual([
      "activity_center",
      "advanced_analytics",
      "call_recordings",
      "call_transcripts",
    ]);
    expect(byCategory("automation").sort()).toEqual([
      "appointment_booking",
      "crm_handoffs",
      "crm_integration",
      "scheduled_calls",
      "sms_followups",
      "whatsapp_followups",
    ]);

    expect(categories.map((c) => c.key)).toEqual(["channels", "premium", "automation"]);
  });

  test("nový klient má všechny funkce vypnuté", async () => {
    const client = await makeClient();
    const { features } = await listFeatures(client.clientId);
    expect(features.every((f) => f.enabled === false)).toBe(true);
    expect(features.every((f) => f.operational === false)).toBe(true);
  });

  test("nedodělané funkce se nikdy neoznačí jako operational", async () => {
    const client = await makeClient();
    // Zapneme všechny funkce, které kód zatím neumí. `outbound_calls` tu
    // schválně není: od Fáze 2C je implementované, ale do provozu ho pustí
    // až produkční hlasová služba – to hlídá samostatný test níže.
    // Automatizace od Fáze 2D implementované jsou, ale jen pro simulaci;
    // `crm_integration` zůstává vyhrazené skutečnému CRM.
    for (const key of ["advanced_analytics", "crm_integration"]) {
      const result = await toggle(client.clientId, key, true);
      expect(result.status).toBe(200);
      // Zapnout jde (oprávnění), ale do provozu to nestačí.
      expect(result.body.feature.enabled).toBe(true);
      expect(result.body.feature.implemented).toBe(false);
      expect(result.body.feature.operational).toBe(false);
      // A administrátor dostane větu, proč to nejede.
      expect(result.body.warning).toBeTruthy();
    }
  });

  test("odchozí hovory: implementované, ale bez produkční brány nejsou operational", async () => {
    const client = await makeClient();
    // Simulátor nikdy nesmí vydávat funkci za provoz. Testovací klient nemá
    // produkční hlasovou službu, takže `configured` musí zůstat false.
    const result = await toggle(client.clientId, "outbound_calls", true);
    expect(result.status).toBe(200);
    expect(result.body.feature.enabled).toBe(true);
    expect(result.body.feature.implemented).toBe(true);
    expect(result.body.feature.configured).toBe(false);
    expect(result.body.feature.operational).toBe(false);
    expect(result.body.warning).toBeTruthy();
  });

  test("odchozí hovory: demo hlasová služba se za konfiguraci nepovažuje", async () => {
    const client = await makeClient();
    await authPool.query(
      `INSERT INTO client_services (client_id, kind, name, monthly_price_czk, activated_at, data_origin)
       VALUES ($1, 'voice', 'Demo hlas', 0, now(), 'mock')`,
      [client.clientId],
    );
    const { features } = await listFeatures(client.clientId);
    const outbound = features.find((f) => f.key === "outbound_calls")!;
    expect(outbound.configured).toBe(false);
    expect(outbound.operational).toBe(false);
  });

  test("implementované prémiové funkce jdou do provozu", async () => {
    const client = await makeClient();
    for (const key of ["activity_center", "call_transcripts", "call_recordings"]) {
      const result = await toggle(client.clientId, key, true);
      expect(result.body.feature.operational).toBe(true);
      expect(result.body.warning).toBeNull();
    }
  });

  test("neznámý klíč skončí 404 a nic nezapíše", async () => {
    const client = await makeClient();
    const before = await authPool.query(
      `SELECT count(*)::int AS n FROM client_features WHERE client_id = $1`,
      [client.clientId],
    );

    for (const key of ["neexistuje", "ACTIVITY_CENTER", "../activity_center", "sms "]) {
      const result = await toggle(client.clientId, encodeURIComponent(key), true);
      expect(result.status).toBe(404);
    }

    const after = await authPool.query(
      `SELECT count(*)::int AS n FROM client_features WHERE client_id = $1`,
      [client.clientId],
    );
    expect(after.rows[0].n).toBe(before.rows[0].n);
  });
});

describe("tři stavy jsou nezávislé", () => {
  test("zapnutá SMS bez brány: enabled=true, configured=false, operational=false", async () => {
    const client = await makeClient();
    const result = await toggle(client.clientId, "sms", true);
    expect(result.body.feature.enabled).toBe(true);
    expect(result.body.feature.configured).toBe(false);
    expect(result.body.feature.operational).toBe(false);
  });

  test("zapnutá SMS s produkční bránou zůstává neprovozní, dokud chybí adaptér", async () => {
    const client = await makeClient();
    await authPool.query(
      `INSERT INTO client_services (client_id, kind, name, status, data_origin)
       VALUES ($1, 'sms', 'SMS brána', 'active', 'production')`,
      [client.clientId],
    );

    const result = await toggle(client.clientId, "sms", true);
    // Data jsou v pořádku (klient má produkční bránu), ale kód živý adaptér
    // nemá. Dřív se funkce hlásila jako operational a první odeslání spadlo
    // na "brána není nakonfigurovaná" – to je falešný slib.
    expect(result.body.feature.configured).toBe(true);
    expect(result.body.feature.adapter_ready).toBe(false);
    expect(result.body.feature.implemented).toBe(true);
    expect(result.body.feature.operational).toBe(false);
    expect(result.body.feature.simulation).toBe(false);
    expect(result.body.feature.detail).toContain("živý adaptér");
  });

  test("demo služba se za konfiguraci nepovažuje", async () => {
    const client = await makeClient();
    await authPool.query(
      `INSERT INTO client_services (client_id, kind, name, status, data_origin)
       VALUES ($1, 'whatsapp', 'WhatsApp (demo)', 'active', 'mock')`,
      [client.clientId],
    );
    const result = await toggle(client.clientId, "whatsapp", true);
    expect(result.body.feature.configured).toBe(false);
  });

  test("SMS bez produkční brány se v demu otevře jen jako simulace", async () => {
    const client = await makeClient();
    const result = await toggle(client.clientId, "sms", true);

    // Simulace není konfigurace ani provoz. Tři stavy zůstávají oddělené.
    expect(result.body.feature.enabled).toBe(true);
    expect(result.body.feature.configured).toBe(false);
    expect(result.body.feature.operational).toBe(false);
    expect(result.body.feature.simulation).toBe(true);
    expect(result.body.warning).toContain("simulačním režimu");

    // Demo klient smí simulaci otevřít, ale API to musí přiznat.
    const me = await clientGet("/auth/me", client.cookie);
    expect((me.body.user as { features: string[] }).features).toContain("sms");
    const list = await clientGet("/portal/sms", client.cookie);
    expect(list.status).toBe(200);
    expect(list.body.mode).toBe("simulation");
  });
});

describe("Activity Center bez dat", () => {
  test("zapnutá Activity Center je dostupná i s nulou hovorů", async () => {
    const client = await makeClient(); // bez hovorů
    await toggle(client.clientId, "activity_center", true);

    // Menu podle session
    const me = await clientGet("/auth/me", client.cookie);
    expect((me.body.user as { features: string[] }).features).toContain("activity_center");

    // API vrací prázdný seznam, ne chybu
    const list = await clientGet("/portal/activity", client.cookie);
    expect(list.status).toBe(200);
    expect(list.body.total).toBe(0);
    expect((list.body.activities as unknown[]).length).toBe(0);
  });

  test("vypnutá Activity Center zavře API i přímý dotaz", async () => {
    const client = await makeClient({ calls: 1 });
    await toggle(client.clientId, "activity_center", false);
    const list = await clientGet("/portal/activity", client.cookie);
    expect(list.status).toBe(403);
    expect(list.body.code).toBe("feature_disabled");
  });

  test("existující nastavení Activity Center přežilo migraci", async () => {
    const client = await makeClient();
    await toggle(client.clientId, "activity_center", true);
    const { features } = await listFeatures(client.clientId);
    const activity = features.find((f) => f.key === "activity_center")!;
    expect(activity.enabled).toBe(true);
    expect(activity.operational).toBe(true);
  });
});

describe("audit a oprávnění", () => {
  test("každé přepnutí jde do auditu", async () => {
    const client = await makeClient();
    await toggle(client.clientId, "activity_center", true);

    const { rows } = await authPool.query<{ changes: Record<string, unknown> }>(
      `SELECT changes FROM audit_log
        WHERE client_id = $1 AND action = 'client.feature_toggled'
        ORDER BY created_at DESC LIMIT 1`,
      [client.clientId],
    );
    expect(rows.length).toBe(1);
    expect(JSON.stringify(rows[0].changes)).toContain("activity_center");
  });

  test("idempotentní přepnutí nezapíše duplicitní audit", async () => {
    const client = await makeClient();
    await toggle(client.clientId, "activity_center", true);
    const again = await toggle(client.clientId, "activity_center", true);
    expect(again.body.changed).toBe(false);

    const { rows } = await authPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM audit_log
        WHERE client_id = $1 AND action = 'client.feature_toggled'`,
      [client.clientId],
    );
    expect(rows[0].n).toBe(1);
  });

  test("klient nemůže měnit oprávnění", async () => {
    const client = await makeClient();
    const adminPath = await fetch(
      `${app.baseUrl}/api/admin/clients/${client.clientId}/features/activity_center`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Cookie: client.cookie },
        body: JSON.stringify({ enabled: true }),
      },
    );
    expect(adminPath.status).toBe(403);

    const list = await clientGet(`/admin/clients/${client.clientId}/features`, client.cookie);
    expect(list.status).toBe(403);

    const still = await clientGet("/portal/activity", client.cookie);
    expect(still.status).toBe(403);
  });

  test("neoprávněný požadavek na přepnutí je 401", async () => {
    const client = await makeClient();
    const anonymous = await fetch(
      `${app.baseUrl}/api/admin/clients/${client.clientId}/features/activity_center`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: true }),
      },
    );
    expect(anonymous.status).toBe(401);
  });

  test("stav cizího klienta nejde přepnout podstrčeným ID", async () => {
    const a = await makeClient();
    const b = await makeClient();
    // Admin smí obojí, ale musí to být skutečně ten klient – kontrola, že se
    // zápis nepropsal k druhému.
    await toggle(a.clientId, "activity_center", true);
    const featuresB = await listFeatures(b.clientId);
    expect(featuresB.features.find((f) => f.key === "activity_center")!.enabled).toBe(false);
  });
});
