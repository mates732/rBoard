# Fáze 2D – Stage 3: dokončení reportu (workflow B a E)

**Stav:** hotovo, čeká na schválení. Jen simulace – žádné reálné zprávy,
hovory, webhooky, credentials, nasazení ani commit.

**Datum:** 11. 12. 2026

---

## 1. Co je hotové

Stage 3 odemyká dvě workflow nad stávajícím enginem:

| Workflow | Klíč | Akce | Výstup |
| --- | --- | --- | --- |
| B – WhatsApp follow-up | `whatsapp_followups` | `whatsapp` | `whatsapp_messages` + vlákno |
| E – naplánovaný odchozí hovor | `scheduled_calls` | `outbound_call` | `outbound_calls` |

Workflow A (SMS) zůstalo beze změny. C (appointment) a D (CRM handoff)
zůstávají `ready=false`; jsou v seznamu vidět, ale scan ani API je nespustí.

### Chování, které drží

- **Jeden logický výstup.** Klíč `auto:<run_id>:wa` / `auto:<run_id>:outbound`
  a unikát `(client_id, output_kind, output_id)` zaručí, že opakované
  provedení ani nový podnět na stejný hovor nevytvoří druhý výstup.
- **Jeden záznam v Activity Center.** B vidí vlákno (`channel='whatsapp'`),
  E požadavek na hovor (`channel='outbound'`), ne každý přechod stavu.
- **Simulace je pojmenovaná.** Zpráva i požadavek mají `provider='simulator'`
  a `data_origin='mock'`; UI i audit je označí jako simulaci.
- **Nic se neúčtuje.** Ani B, ani E nevytvoří `usage_events`; rozpočet se
  nehýbe. `enabled`, `configured`, `operational` a `simulation` zůstávají
  oddělené – B a E nejsou Operational.
- **B nesahá na provozní vlákno.** `startConversation` odmítne vlákno
  s `data_origin != 'mock'` (`conversation_not_simulated`).
- **E nikdy nezavolá.** `createOutboundCall` vzniká jako `queued`; termín
  drží `automation_runs.run_at`, takže se neposílá minulé `scheduledFor`.
- **Oprávnění dvakrát.** Při založení spuštění i při provedení. Vypnutá
  funkce nebo kanál = `channel_unavailable`; cizí asistent =
  `assistant_missing`; chybějící číslo = `missing_recipient`.
- **Zrušené a budoucí spuštění se neprovede.** Claim bere jen `scheduled`
  s `run_at <= now`; `cancel` zapíše krok a hovor nevznikne.

## 2. Změněné soubory

| Soubor | Změna |
| --- | --- |
| `server/automations/registry.ts` | `ready=true` pro B a E, výchozí šablona a účel, `defaultPurpose`. |
| `server/automations/engine.ts` | Dispatch podle `workflow.action`, tři akční funkce, `RunConfig`, `ClaimedRun.run_at`. |
| `server/automations/triggers.ts` | Okno skenu `now + 2 s`, `last_scan_at` přes `authPool`. |
| `server/routes/automations.ts` | `when`, `purpose`, `scenario`, kontrola kanálu při plánování, `assistants` v odpovědi. |
| `src/pages/admin-automations.tsx` | Výběr workflowu, pole pro kontakt/účel/termín/scénář, select asistenta. |
| `tests/automation-workflows-b-e.test.ts` | 21 nových testů (B, E, retry, izolace, žádná spotřeba). |
| `tests/automation-engine.test.ts` | Očekávaná množina `ready` = A + B + E. |

## 3. Dvě skutečné vady nalezené testy

1. **`last_scan_at` se nikdy neposouval.** UPDATE pod rolí `client` tiše
   zasáhl 0 řádků kvůli RLS. Marker se teď posouvá přes `authPool`, jen pro
   předaného klienta a jen dva sloupce; konfigurace se nemění.
2. **Scan mohl minout čerstvou událost.** Databáze píše `updated_at`
   s vyšší přesností než JS hodiny, takže hovor vzniklý ve stejné
   milisekundě vypadl z okna. Okno teď končí na `now + 2 s`; dedupe zůstává.

## 4. Ověření

| Kontrola | Výsledek |
| --- | --- |
| `tsc -b` | čisté |
| `tsc --noEmit -p tsconfig.test.json` | čisté |
| `bun run build` | čisté (jen varování na velikost chunků) |
| `bun test --preload ./tests/setup.ts` | **387/387**, dvakrát za sebou |
| `tests/automation-workflows-b-e.test.ts` | 21/21 |
| `tests/automation-engine.test.ts` | 18/18, stabilní při opakování |

### Živé API (simulace, demo klient DentalCare)

- WhatsApp podnět → `succeeded`, 1 zpráva, 1 vlákno, 1 Activity, 0 usage.
- Hovor s budoucím `when` → `scheduled`; cancel → `cancelled`, bez hovoru.
- Okamžitý hovor → `succeeded`, 1 `outbound_call`, klíč
  `auto:<run_id>:outbound`, 0 usage.
- `usage_events` zůstaly na 170 seedovaných, automace nepřidaly žádnou.

### UI

- Desktop `/admin/automatizace`: workflow list se šablonami a selectem
  asistenta, ruční podnět s výběrem workflowu, historie
  (WhatsApp / Naplánovaný hovor / Zrušeno) a detail spuštění s časovou osou
  a textem „Skutečné volání neproběhne“.
- Mobil 390 px: bez vodorovného přetečení, detail spuštění čitelný, tabulka
  historie se zalamuje.

## 5. Známé omezení

`tests/outbound-calls.test.ts` → `filtr asistenta vrátí jen jeho hovory`
je závislý na datech, která v `rboard_test` zůstanou z předchozích testů.
Na čerstvé databázi jednou selhal, na aktuální sadě prošel dvakrát.
Není to regrese Stage 3; zapsáno v `docs/TECHNICAL-DEBT.md` 3.1c s návrhem
opravy (test si má založit vlastní asistenty).

## 6. Co Stage 3 záměrně neřeší

- C (appointment) a D (CRM handoff) – `ready=false`.
- Reálné SMS/WhatsApp/hovory, produkční credentials, webhooky.
- Frontu `jobs` pro automatizace – engine má vlastní claim nad
  `automation_runs`.
- Nasazení, commit, migrace do produkce.

## 7. Brána Stage 3

Stage 3 je hotová a zastavuje se před review. Další krok je rozhodnutí, zda
pokračovat Stage 4 (C + D), nebo zůstat u simulace a řešit jen úklid testů
a dokumentace.
