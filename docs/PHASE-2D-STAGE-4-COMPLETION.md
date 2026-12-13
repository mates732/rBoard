# Fáze 2D – Stage 4: termíny a interní CRM handoff

> Dokončeno 11. 12. 2026. Stage 4 odemyká workflow C (rezervace termínů) a
> D (interní CRM handoff). Vše zůstává v simulaci: žádný externí kalendář,
> žádné reálné CRM, žádná odeslaná komunikace a žádné `usage_events`.

## Co je hotové

### Datový model

Migrace `db/migrations/027_appointments_crm.sql`:

| Tabulka | Účel |
| --- | --- |
| `appointments` | Termín: kontakt, služba, `starts_at`/`ends_at`, stav, zdroj, `rescheduled_from`, `cancel_reason`, `data_origin`. |
| `appointment_events` | Append-only historie přechodů a změn termínu. |
| `crm_handoffs` | Interní fronta: souhrn, priorita, stav, přiřazení, zdroj, `version`. |
| `crm_handoff_events` | Append-only historie stavů a přiřazení. |

Migrace `028_handoff_version.sql` přidává `crm_handoffs.version` pro
optimistické zamykání. Všechny čtyři tabulky mají RLS, granty a indexy;
částečný unikát `appointments_active_slot_idx` drží nejvýš jeden aktivní
termín na klienta a čas začátku.

### Služby

- `server/appointments.ts` – mřížka a otevírací doba (`isSlotOnGrid`,
  `isBookableSlot`, `freeSlots`), založení, potvrzení, zrušení, přesun a
  seznam aktivních termínů. Přesun zruší původní termín s
  `cancel_reason='rescheduled'` a nový odkáže přes `rescheduled_from`.
- `server/crm-handoffs.ts` – založení a změna handoffu, povolené přechody
  (`new → assigned → in_progress → closed`), historie a `expectedVersion`.
  Neshoda verze vrátí konflikt, nikdy tiché přepsání.

### API

| Metoda a cesta | Ochrana |
| --- | --- |
| `GET /api/admin/appointments/slots` | `requireAdmin` + výběr klienta |
| `GET/POST /api/admin/appointments` | `requireAdmin` |
| `POST /api/admin/appointments/:id/confirm\|cancel\|reschedule` | `requireAdmin` |
| `GET/POST /api/admin/crm/handoffs` | `requireAdmin` |
| `PATCH /api/admin/crm/handoffs/:id` | `requireAdmin` + `expectedVersion` |
| `GET /api/portal/appointments/slots` | `requireClient` + zapnutá funkce |
| `GET/POST /api/portal/appointments` | `requireClient` + zapnutá funkce |
| `POST /api/portal/appointments/:id/cancel\|reschedule` | `requireClient` + vlastnictví |
| `GET /api/portal/handoffs` | `requireClient` + zapnutá funkce, jen čtení |

Portálové založení i přesun vyžadují `Idempotency-Key`. Klient bez zapnuté
funkce dostane 403, ne prázdný seznam. Portál nikdy nedostane přiřazení,
verzi, interní historii, kontaktní telefon ani `data_origin`.

### Engine a workflow

- `executeAppointmentAction` ověří mřížku v okamžiku provedení, založí
  termín a volitelně pošle jednu notifikaci (`auto:<run_id>:notify`).
- `executeHandoffAction` složí souhrn z metadat; nikdy nepřebírá přepis
  hovoru. Výstup má klíč `auto:<run_id>:handoff`.
- `appointmentCandidates` v `triggers.ts` zakládá podnět pro D z
  potvrzeného termínu (`appointment.confirmed`). C je jen ruční
  (`triggerTypes: ["manual"]`), automatická rezervace z hovoru se nevymýšlí.
- Registr má `ready: true` u všech pěti workflow. To ale neznamená
  `operational`; simulace zůstává oddělená a v produkci se nezapne.

### Obrazovky

- `/admin/rezervace` – výběr dne a slotu, založení, potvrzení, zrušení a
  přesun termínu.
- `/admin/crm` – fronta handoffů, přiřazení, změna stavu, historie.
- `/portal/rezervace` – volné termíny, žádost, seznam, přesun a zrušení.
- `/portal/pozadavky` – jen souhrn, stav a časy; žádná interní pole.

Navigace se zobrazuje podle zapnuté funkce, ale o datech rozhoduje backend
u každého endpointu.

## Testy a ověření

- `tests/scheduling.test.ts`: 27 testů – mřížka a předstih, souběh pěti
  požadavků na jeden slot, idempotence, přesun, přechody handoffu,
  optimistické zamykání, RLS, engine C/D, notifikace, sken, HTTP gating a
  klientský výstup bez interních polí.
- Celá sada: **414/414**, `tsc -b`, testovací typecheck i `bun run build`
  čisté.
- Runtime QA v náhledu:
  - admin desktop 1365 px – rezervace i CRM fronta bez vodorovného přetečení,
  - admin mobil 390 px – rezervace a modal „Upravit handoff“ bez přetečení,
  - portál desktop 1365 px – žádost, přesun, zrušení i přehled požadavků,
  - portál mobil 390 px – obě stránky bez přetečení, tabulka se zalamuje,
  - CRM fronta na 1365 px – akce jsou pod sebou a celé vidět (před opravou
    se „Uzavřít“ ořezávalo o okraj karty),
  - CRM fronta na 390 px – řádek se zobrazí jako karta se štítky
    „Stav / Priorita / Přiřazeno“ a akcemi přes celou šířku.

## Vědomá omezení

- Žádný externí kalendář ani CRM. Termín ani handoff neopustí databázi.
- Notifikace k termínu je simulovaná SMS/WhatsApp, ne reálné odeslání.
- Portálový handoff je jen pro čtení; klient nemůže měnit stav.
- C se nespouští automaticky z hovoru, jen ručně nebo z administrace.
- Opakované termíny, kapacity zdrojů a více poboček nejsou součástí Stage 4.
- Čas se zobrazuje v `Europe/Prague`; klient v jiném pásmu nevidí svůj
  lokální čas.
- Reálná integrace, credentials a produkční provoz patří do Fáze 8.

## Co Stage 4 nemění

Stage 3 (A, B, E) zůstává beze změny. SMS, WhatsApp ani odchozí hovory
neodesílají nic ven a nevytvářejí `usage_events`. Stage 4 neobsahuje commit,
push ani deploy.
