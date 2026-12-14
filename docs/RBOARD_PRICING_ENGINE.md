# RBOARD_PRICING_ENGINE

Dynamický cenový engine rBoardu: z interních nákladů poskytovatelů počítá
ekonomiku asistenta, z tarifů a dohod zákazníka počítá tržby a obojí drží
odděleně – historické události nesou vlastní snapshot pravidel, takže
pozdější změna komponenty, tarifu nebo kurzu nikdy nepřepíše historii
ani už vystavené částky.

Stav: implementováno na větvi `feature/pricing-engine`, ověřeno testy
(453/453). **Produkční migrace 031 na Dellu zatím neběžela** – nasazení
vyžaduje samostatnou autorizaci, viz „Nasazení do produkce“ níže.

## Jak je to poskládané

```
cost_components ──► provider_profiles (sady komponent poskytovatele)
       │
       └──────────► assistant_cost_profiles (sestava pro asistenta)
                          │
                          ▼ estimateAssistantVariableCost()
usage_events ◄── recordBillableUsage()   (tržba podľa dohody / legacy)
       │                ▲
       │                └── customer_agreements ──► tariffs (+versions)
       ▼
provider_cost_records (odhad vs. skutečná cena poskytovatele vs. ruční úprava)
```

- **Tržba zákazníka** vychází z jeho aktivní dohody a tarifu. Bez dohody
  platí legacy rozpočtová sazba (`client_budget_rates` / `budget_rates`)
  přesně jako před cenovým enginem.
- **Náklad** je interní: odhad z profilu asistenta per událost, skutečná
  cena poskytovatele, když ji dodá (Vapi `cost` / `costBreakdown.total`),
  nebo ruční rekonsiliace adminem. Náklad nikdy nemění účtovanou tržbu.
- **Snapshot** každé události (`usage_events.pricing_snapshot`) obsahuje
  dohodu, verzi tarifu a jeho řádek, included množství, spotřebu před
  událostí, nadlimitní množství, cenu, slevu, odhad nákladů i případné
  chyby (např. `missing_fx`). Dohoda navíc váže `tariff_version`, takže
  portál i ingest čtou řádky tarifu z verze platné při založení dohody.

## included allowance a přechod přes limit

U události se počítá spotřeba služby v aktuálním období (Europe/Prague)
**před** touto událostí. Zaplacená je jen část nad included množstvím:

```
billable = max(0, použito_před + množství − max(použito_před, included))
```

Hovor, který limit jen zčásti překročí, se tedy nezaplatí celý overage
sazbou – zaplatí se jen přesah. Protože `recordBillableUsage` účtuje
jednotkovou cenu za celé množství, ingest předává efektivní cenu
`tržba_události / celkové množství`; přesná tržba události je uložená
v snapshotu (`revenueCzkCents`) a v `amount_czk`.

## Rozpočet a pauza asistenta

Cenový engine rozpočtovou logiku nemění, jen dodává cenu. Při vyčerpání
měsíčního rozpočtu a vypnutém post-budget režimu se událost nad limit
nezaúčtuje a asistenti se pozastaví (včetně doručení do Vapi) stejně
jako dosud – hlídá to test rozpočtu v `tests/pricing-engine.test.ts`.

## Bezpečnost a izolace

- Admin API `/api/admin/pricing/*` je celé za `requireAdmin`. Komponenty,
  kurzy, profily, tarify, dohody, scénáře, záznamy nákladů i úpravy jsou
  interní finanční data.
- Portálový endpoint `/api/portal/commercial` běží za `requireClient`,
  klienta bere výhradně ze session a vrací jen komerční DTO: tarif,
  měsíční poplatek, included/použito/zbývá, cenu nad limit, rozpočet
  a případný předplacený zůstatek. **Nikdy** náklady, marži, komponenty
  ani identifikátory poskytovatele.
- RLS (migrace 031): interní tabulky jsou admin-only; klient smí číst
  jen svou dohodu a z ní odvozený tarif.
- Ke každé mutaci se zapisuje audit (`pricing.*` akce v `audit_log`).

## Fallback při nenasazené migraci

Ingest hovoru je proti migraci 031 odolný: když cenové tabulky chybí
nebo lookup selže, zapíše se do logu varování a hovor se zúčtuje legacy
sazbou beze snapshotu. Nasazení kódu před migrací tedy nerozbije
webhook ani rozpočtování, ale cenový engine do té chvíle nic nepočítá.

## Omezení (vědomá)

- Skutečnou cenu zatím umí vytěžit jen adaptér Vapi z těla
  end-of-call-report. Další poskytovatelé = nový adaptér, viz
  `RBOARD_PROVIDER_COST_INTEGRATION.md`. Žádné ceny ani endpointy
  poskytovatelů se nevymýšlejí.
- Měsíční poplatek tarifu se zatím nefakturuje automaticky – je to
  kalkulační a portálová veličina. Tržba z něj v `usage_events` nevzniká.
- E-mail/SMS/WhatsApp nemají živý ingest do cenového enginu; jejich
  náklady jdou přes kalkulačku a přímé `recordBillableUsage`
  s `pricingSnapshot` (viz test hybridního asistenta).
- Fixní měsíční náklady komponent se do odhadu per událost nezahrnují
  (patří do měsíční ekonomiky kalkulačky) – jinak by se započetly
  u každého hovoru znovu.

## Nasazení do produkce (vyžaduje samostatnou autorizaci)

1. Záloha produkční DB mimo `--no-privileges` (viz runbook).
2. Nasadit větev, aplikovat migraci 031
   (`RBOARD_DB_*=produkce bun run server/migrate.ts`).
3. Ověřit `/readyz`, přihlášení admina, syntetický podepsaný webhook
   přes loopback a portálový přehled testovacího klienta.
4. Teprve potom zakládat reálné tarify a dohody – každá dohoda změní
   účtování daného klienta od data účinnosti.

## Související dokumenty

- `RBOARD_DYNAMIC_COST_ARCHITECTURE.md` – náklady, alokace, FX, přesná aritmetika
- `RBOARD_TARIFF_CONFIGURATION.md` – tarify, dohody, override, slevy
- `RBOARD_FINANCIAL_CALCULATOR.md` – kalkulačka, markup vs. marže, scénáře
- `RBOARD_PROVIDER_COST_INTEGRATION.md` – odhad vs. skutečnost, rekonsiliace
- `RBOARD_FINANCIAL_TEST_RESULTS.md` – naměřené výsledky testů


## Fáze 2 – produkční připravenost (2026-12-14)

Migrace 034 přidává opakované účtování předplatného
(`billing_subscriptions`, `subscription_charges` – viz
`RBOARD_RECURRING_BILLING.md`), řádnou hybridní allowance
(per-asistent stropy na dohodě) a rekonsiliační pohled
(`RBOARD_FINANCIAL_RECONCILIATION.md`). Pre-call autorizaci
a ukončení běžícího hovoru ověřuje sekce Fáze 2
v `RBOARD_COMMERCIAL_ENFORCEMENT.md`. Nasazení na Dell se řídí
`RBOARD_PRODUCTION_PREFLIGHT.md` a vyžaduje samostatnou autorizaci;
produkční DB má k 2026-12-14 aplikováno po migraci 030.
