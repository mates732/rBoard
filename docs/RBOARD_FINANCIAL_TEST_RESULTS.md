# RBOARD_FINANCIAL_TEST_RESULTS

Výsledky ověření cenového enginu, 2026-12-14, větev
`feature/pricing-engine`. Nebyla nasazena žádná změna do produkce
na Dellu a nebylo provedeno žádné volání do Vapi – všechny
webhookové testy jsou syntetické podepsané lokální požadavky.

## Prostředí

- Izolovaná PostgreSQL 15 (`rboard-pg15-check`, socket
  `/tmp/rboard-pg15`, port 5433), databáze `rboard_test`
  po dropu znovu vytvořena, migrace aplikována přes
  `server/migrate.ts`: **31 migrací včetně `031_pricing_engine`**.
- Testy: `bun test --preload ./tests/setup.ts` s
  `RBOARD_PGSOCK=/tmp/rboard-pg15 RBOARD_PGPORT=5433`.
  Oficiální cesta `scripts/test-db.sh` nebyla použita, protože na
  tomto stroji nejsou nativní binárky PostgreSQL 15
  (`/usr/lib/postgresql/15/bin` chybí); testovací databáze je proto
  stejná, jen spravovaná docker kontejnerem.

## Výsledky

| Kontrola | Výsledek |
| --- | --- |
| Plná testovací sada | **453 pass / 0 fail / 1906 expect() / 29 souborů** (před enginem 431/0/1753/28 – přírůstek je nový soubor) |
| `tests/pricing-engine.test.ts` | 22 pass / 0 fail / 152 expect() |
| Cílené regresní testy (pricing, Vapi ingest, rozpočet, portál) před UI | 70 pass / 0 fail |
| `bunx tsc -b` (produkční tsconfig) | čisté, bez chyb |
| `bunx tsc --noEmit -p tsconfig.test.json` | čisté, bez chyb |
| `bun run build` (frontend) | úspěšný (2247 modulů; jen obvyklé varování na velikost chunku) |
| `bun run lint` | exit 1 kvůli **pre-existing chybě** `tests/vapi-ingestion.test.ts:561` (`toBeCloseTo` – soubor touto větví nedotčen); všechny ostatní nálezy jsou pre-existing warningy. V novém testu byl matcher nahrazen přesnou hodnotou |

## Co nové testy ověřují

Jednotkové (bez DB):

- přesná decimální aritmetika (desetinná čárka, half-up na haléře),
- variabilní náklad s FX a chybějící kurz jako chyba,
- fixní intervaly (rok/12, den×30, `one_time` mimo měsíční total),
  minimální měsíční závazek dorovnává,
- podmíněná komponenta bez podmínky a množství nepřidá nic,
- tarif: included allowance před overage, asistenti nad rámec, sleva,
- markup ≠ marže, bod zvratu (vč. nemožnosti při nulové marži),
- adaptér skutečných nákladů Vapi bere jen kladné ověřitelné tvary.

Integrační (API + DB + podepsaný webhook):

- **A – hlas end-to-end**: 60 minut v paušálu → tržba 0 Kč,
  odhad 120 Kč (`60 × 0,08 USD × 25`), skutečná Vapi cena 4,80 USD →
  120 Kč se statusem `actual`; dalších 10 minut → 60 Kč.
- **B/C/D – hybridní asistent**: hlas + SMS + WhatsApp + e-mail
  v kalkulačce profilu = 146,25 Kč přesně.
- **E – historická integrita**: po editaci tarifu (6 → 99 Kč)
  i komponenty zůstává snapshot události i portálová cena na
  verzi dohody (6 Kč); `amount_czk` se nemění.
- **F – duplicita**: opakovaná stejná dodávka webhooku i přímé
  `recordBillableUsage` se stejným `external_id` zapíšou jednu
  událost.
- Dohoda se slevou a override řádku (přesah 5 × 20 Kč × 50 % = 50 Kč),
  včetně opravy účtování hovoru, který limit jen zčásti překročí.
- Legacy fallback bez dohody (tarif null, rozpočtová sazba).
- Chybějící FX kurz k datu události → `missing_fx` ve snapshotu.
- Vyčerpání rozpočtu pozastaví asistenta i s cenovým enginem.
- Rekonsiliace změní náklad (2 USD × 25 = 50 Kč), tržba 60 Kč zůstává;
  finanční úpravy (credit) se ukládají a listují.
- Bezpečnost: klient → admin API 403, admin → portálový přehled 403,
  anonym 401; portál bez dohody vrací `agreement: null` a jen svůj
  rozpočet; portálové DTO neobsahuje žádné nákladové/maržové klíče;
  klientská RLS session nevidí nákladové komponenty; neznámý
  asistent ve webhooku nezapíše usage.

Během vývoje testy odhalily a byly opraveny tři skutečné chyby:
explicitní NULL do `effective_from NOT NULL DEFAULT` při založení
komponenty, duplicita řádků verzí při první editaci tarifu/komponenty
a účtování celého hovoru overage sazbou při částečném překročení
included allowance.

## Co ověřeno není

- Produkční migrace 031 a nasazení na Dell – záměrně neprovedeno,
  vyžaduje samostatnou autorizaci.
- Reálné volání/Vapi payload – testy používají syntetické podepsané
  události; skutečný end-of-call z Vapi nebyl v této větvi posílán.
- Ruční vizuální QA nové admin stránky v prohlížeči – ověřena je
  kompilace, build a API, které stránka používá.
- Lint: pre-existing chyba výše trvá i mimo tuto větev.
