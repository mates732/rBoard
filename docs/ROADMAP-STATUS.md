# Stav roadmapy rTech 1.0

> Mapování devíti fází roadmapy na skutečný kód k 8. 12. 2026. Odkazy míří na
> soubory a testy v repozitáři. Nic není označené jako hotové jen proto, že
> existuje obrazovka.

Legenda: **Hotovo** · **Částečně** · **Nezapočato** · **Blokováno** ·
**Vyžaduje reálnou integraci**

---

## Fáze 1 – Audit a stabilizace

| Položka | Stav | Důkaz |
| --- | --- | --- |
| Audit architektury | Hotovo | `docs/ARCHITECTURE.md` |
| Audit rBoard | Hotovo | `docs/PRODUCT-STATUS.md` §2, `tests/clients.test.ts`, `tests/assistants.test.ts` |
| Audit portálu | Hotovo | `docs/PRODUCT-STATUS.md` §3, `tests/portal-*.test.ts` |
| Audit integrací | Hotovo | `docs/PRODUCT-STATUS.md` §7–9 |
| Stabilizace (testy, typecheck, build) | Hotovo | 283 testů (k 8. 12. 2026), 3 typechecky, build |
| Dokumentace stavu | Hotovo | tento soubor a tři další v `docs/` |
| Oprava kritického nálezu | Hotovo | migrace 017, `tests/db-isolation.test.ts` |

**Zbytkové riziko:** Vapi integrace bez reálného provozu (viz Fáze 8).

---

## Fáze 2 – Dokončení interního produktu

| Funkce | Stav | Poznámka |
| --- | --- | --- |
| 2.1 Správa asistentů | Hotovo | CRUD, přiřazení, stav, outbox. `server/routes/admin.ts`, `tests/assistants.test.ts`. |
| 2.2 Activity Center | Hotovo | Seznam, filtry, stránkování, detail, přepis, nahrávka. `tests/activity-center.test.ts`, `tests/vapi-ingestion.test.ts`. |
| 2.3 SMS modul | **Hotovo (2A, simulace)** | Schéma, události, rozhraní poskytovatele, simulátor, portál i admin. Reálná brána až ve Fázi 8. `tests/sms.test.ts`. |
| 2.4 WhatsApp modul | **Hotovo (2B, simulace)** | Vlastní konverzace a zprávy, události, rozhraní poskytovatele, simulátor, portál i admin. Reálná brána až ve Fázi 8. `tests/whatsapp.test.ts`. |
| 2.5 Odchozí hovory | **Hotovo (2C, simulace)** | Vlastní `outbound_calls` + události, deterministický simulátor, portál i admin, Activity Center. Bez volání poskytovatele. `tests/outbound-calls.test.ts`, browser QA `artifacts/qa/phase-2c-stage-3/`. |
| 2.6 Automatizace | **Hotovo v simulaci (2D, Stage 4)** | Engine, registry a admin UI. Hotové všechny: A (SMS), B (WhatsApp), E (naplánovaný hovor), C (rezervace termínů) a D (interní CRM handoff). `tests/automation-engine.test.ts`, `tests/automation-workflows-b-e.test.ts`, `tests/scheduling.test.ts`. |
| 2.7 Analytika | Částečně | KPI a měsíční řady ano; samostatná sekce chybí. |
| 2.8 Fakturace a spotřeba | Částečně | Data a přehled ano; generování faktur stub. |

**Stav 2A:** SMS je hotová v simulaci a je zapojená do `client_activity`, takže
se zprávy zobrazují i v Activity Center.

**Stav 2B:** WhatsApp je hotový ve stejném vzoru – vlastní tabulky konverzací
a zpráv (ne řádek v `sms_messages`), deterministický simulátor, idempotence,
opakování, portál i admin simulátor, napojení na Activity Center (jeden řádek
na konverzaci, plné vlákno v detailu). Simulace zůstává oddělená od
`configured`/`operational`: `enabled=true, configured=false,
operational=false, simulation=true`.

**Stav 2C (Stage 3 hotová):** odchozí hovory mají vlastní tabulku
`outbound_calls` a historii `outbound_call_events`. Simulátor je deterministický,
posouvá stav po jednom kroku a nikdy nevolá síť. Simulace nevytváří
`usage_events`, takže nehýbe rozpočtem. Portál umí vytvoření s plánováním,
detail, historii, zrušení s potvrzením a opakování; admin simulátor filtruje
podle klienta, asistenta, stavu a data a umí scénář, posun, zrušení i opakování.
Activity Center má jeden řádek na interakci. `calls` zůstává jen pro hovory
hlášené poskytovatelem, propojení `outbound_calls.call_id` je v 2C vždy `NULL`.

**Stav 2D (Stage 4 hotová):** automatizace mají vlastní engine nad
`automation_runs` a `automation_run_steps`, registry s `ready` příznakem a
admin obrazovku `/admin/automatizace`. Všech pět workflow vytvoří právě jeden
simulovaný výstup, respektuje vypnutou funkci i kanál, kontroluje oprávnění
při založení i provedení a nikdy nevytvoří `usage_events`. Stage 4 doplnila
C (rezervace termínů) a D (interní CRM handoff) včetně admin a klientských
obrazovek, souběžné rezervace, idempotence, optimistického zamykání a RLS.
Žádný externí kalendář ani CRM se nevolá. Reálná integrace není zahájená.

---

## Fáze 3 – Centrální správa funkcí

| Položka | Stav | Důkaz |
| --- | --- | --- |
| 3.1 Kategorie funkcí | Hotovo | `premium_features.category`, 10 řádků (channels/premium/automation). |
| 3.2 Tři nezávislé stavy | Hotovo | `server/features.ts`, `tests/feature-registry.test.ts` |
| 3.3 Administrace funkcí | Hotovo | `GET/PATCH /api/admin/clients/:id/features`, audit |
| 3.4 Budoucí balíčky | Nezapočato | Návrh: balíček = množina klíčů, dnes ruční přepínače. |

**Poznámka:** `implemented=false` je správně „neexistuje kód“, ne „chybí
konfigurace“. Nula hovorů u `internal` neznamená nekonfigurováno.

---

## Fáze 4 – Integrační simulátor

| Položka | Stav |
| --- | --- |
| 4.1 Vapi simulátor | Nezapočato (vzorky se posílají skriptem) |
| 4.2 SMS simulátor | Hotovo pro SMS – admin stránka umí odeslání, doručení, selhání, čekání, opakování i příjem |
| 4.3 WhatsApp simulátor | Hotovo pro WhatsApp – stejné scénáře nad konverzacemi |
| 4.3b Simulátor odchozích hovorů | Hotovo – scénáře `completed/answered/no_answer/busy/failed`, posun po jednom kroku, zrušení a opakování |
| 4.4 Simulátor automatizací | Nezapočato |
| 4.5 Rozhraní simulátoru | Částečně – tři samostatné admin stránky (SMS, WhatsApp, odchozí hovory), žádné jednotné rozhraní |
| 4.6 Testy simulátoru | Částečně – `tests/sms.test.ts`, `tests/whatsapp.test.ts`, `tests/outbound-calls.test.ts`; chybí společná sada scénářů |

**Poznámka:** Ingestion je navržený tak, aby simulátor mohl posílat stejné
payloady jako Vapi a prošel stejnou cestou (`ingestVapiMessage`). To je
předpoklad pro 4.6, ne hotová věc.

---

## Fáze 5 – UX a klientská zkušenost

| Položka | Stav | Důkaz |
| --- | --- | --- |
| 5.1 rBoard UX | Hotovo | Stránky v `src/pages/admin.tsx`, `src/pages/pricing.tsx` |
| 5.2 Portál UX | Hotovo | 13 rout, `src/pages/portal-*.tsx` |
| 5.3 Stavy stránek | Hotovo | `ErrorState`, `Empty`, skelety v `src/components/ui.tsx` |
| 5.4 Browser QA | Hotovo | `artifacts/qa/phase-1/`, skript `artifacts/qa/phase-1/qa.mjs` |

**Omezení:** Screenshoty jsou z dev dat; produkční vzhled se může lišit
v datech, ne v rozložení.

---

## Fáze 6 – Bezpečnost a spolehlivost

| Položka | Stav | Důkaz |
| --- | --- | --- |
| 6.1 Autentizace | Hotovo | `server/auth.ts`, `tests/http.test.ts` |
| 6.2 Izolace tenantů | Hotovo | `tests/portal-security.test.ts`, `tests/db-isolation.test.ts` |
| 6.3 Autorizace funkcí | Hotovo | Gate na `operational`, testy v `feature-registry` |
| 6.4 Bezpečnost webhooku | Hotovo v kódu | `tests/vapi-ingestion.test.ts` (podpis, replay, duplicita) |
| 6.5 Spolehlivost | Částečně | `tests/reliability.test.ts`; worker restart a výpadek DB nejsou testované na živém procesu |
| 6.6 Ochrana dat | Hotovo | Testy ověřují, že portál neposílá náklady ani URL |
| 6.7 Záloha a obnova | Částečně | Skripty `backup.sh`/`restore.sh` existují; obnova nebyla v této fázi spuštěná |

**Blokuje:** 6.5 a 6.7 vyžadují běžící Docker, který v tomto prostředí není.

---

## Fáze 7 – Připravenost na produkci

| Položka | Stav | Poznámka |
| --- | --- | --- |
| 7.1 Infrastruktura | Hotovo v konfiguraci | `Dockerfile`, `docker-compose.yml`, `deploy/Caddyfile` |
| 7.2 Prostředí | Hotovo v dokumentaci | `.env.example`, `docs/DEPLOYMENT.md` |
| 7.3 Síť | Připraveno | Caddy, TLS, interní síť; veřejné webhooky se neaktivují |
| 7.4 Provoz | Částečně | Healthchecky, logy, zálohy; chybí plán údržby a rollback dokument |
| 7.5 Report připravenosti | Nezapočato | `docs/PRODUCTION-READINESS.md` nevznikl |

**Poznámka:** Docker v tomto prostředí neběží, takže compose nebyl spuštěný.
Konfigurace je ověřená čtením, ne během.

---

## Fáze 8 – Reálné integrace

| Integrace | Stav |
| --- | --- |
| 8.1 Vapi | **Vyžaduje reálnou integraci** – kód hotový, nikdy neověřený provozem |
| 8.2 SMS provider | Nezapočato |
| 8.3 WhatsApp Business | Nezapočato |
| 8.4 CRM, kalendáře | Nezapočato |

**Blokuje:** Fáze 8 začíná až po Fázích 1–7. Dnes není splněno 7.5 a část 6.5/6.7.

---

## Fáze 9 – Přijetí a spuštění

| Položka | Stav |
| --- | --- |
| 9.1 End-to-end cesta | Částečně – interní část ano, reálné hovory ne |
| 9.2 Kvalitativní brány | Částečně – testy/typecheck/build ano, browser QA ano, obnova ne |
| 9.3 Spouštěcí dokumentace | Nezapočato |

**Nesmí se nasadit** bez explicitního schválení a bez Fáze 8.

---

## Souhrn

| Fáze | Stav |
| --- | --- |
| 1 Audit a stabilizace | **Hotovo** |
| 2 Interní produkt | **Částečně** (2.1–2.5 hotové, 2.3–2.6 v simulaci; chybí analytika a generování faktur) |
| 3 Správa funkcí | **Hotovo** (3.4 nezapočato) |
| 4 Simulátor | **Částečně** (SMS, WhatsApp, odchozí hovory a automatizace A/B/E ano; Vapi a workflow C/D ne) |
| 5 UX | **Hotovo** |
| 6 Bezpečnost | **Částečně** |
| 7 Připravenost | **Částečně** |
| 8 Reálné integrace | **Nezapočato / blokováno** |
| 9 Spuštění | **Nezapočato** |

**Další krok podle roadmapy:** projít Stage 4 (C a D) a rozhodnout, jestli
před reálnou integrací proběhne úklid testů a analytika. Reálná
integrace patří až do Fáze 8 a musí mít produkční credentials, webhook i
propojení `outbound_calls.call_id` na skutečný hovor. Fáze 8 nesmí začít dřív.
