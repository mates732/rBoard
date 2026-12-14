# RBOARD_PROVIDER_COST_INTEGRATION

Tři úrovně nákladového údaje u každé události a pravidlo, že
rekonsiliace nikdy nemění účtovanou tržbu zákazníka.

## Úrovně

1. **Odhad** (`provider_cost_records.estimated_czk`) – z nákladového
   profilu asistenta a skutečného množství. Počítá se při ingestu
   hovoru (`estimateAssistantVariableCost`). Bez aktivního profilu
   je odhad prázdný, ne nulový.
2. **Skutečná cena poskytovatele** (`actual_amount`, `actual_currency`,
   `actual_czk`, `fx_rate`) – vytěží adaptér poskytovatele z jeho
   dat a převede kurzem k datu události (`status = actual`).
3. **Ruční rekonsiliace** (`status = manual`) – admin zadá částku
   a volitelně vlastní kurz. Když kurz chybí v tabulce, záznam zůstane
   `unconverted` a částka se neuhádne.

Finanční přehled používá přednost: skutečná > ruční > odhad >
legacy `usage_events.cost_czk`. Přehled proto ukazuje obě složky
(skutečnou i odhadovanou) zvlášť.

## Adaptéry (`server/pricing/provider-cost.ts`)

`ProviderCostAdapter` má jen dvě věci: identifikátor poskytovatele
a extrakci ověřitelného tvaru z payloadu. Žádné volání poskytovatele,
žádné dotahování ceny zpětně.

Aktuálně jediný adaptér – **Vapi**, z `end-of-call-report`:

- `message.cost` (kladné číslo) = cena v USD,
- jinak `message.costBreakdown.total` = cena v USD,
- jinak `null` (záznam zůstane na odhadu).

Nic dalšího se z Vapi payloadu nečte a nic se nevymýšlí. Nový
poskytovatel = nový adaptér v tomto souboru + registrace do
`providerCostAdapters`; ingest ani výpočet tržby se nemění.

## Tok při hovoru

```
end-of-call-report (podepsaný webhook)
  ├─ dohoda + tarif k datu události → cena (nebo legacy sazba)
  ├─ odhad nákladů z profilu asistenta podle délky hovoru
  ├─ recordBillableUsage(...)  ──► usage_events (+ snapshot, provider_cost_czk = odhad)
  └─ provider_cost_records     ──► odhad a případně skutečná Vapi cena
```

Živý ingest cenového enginu dnes existuje jen pro Vapi hovory.
SMS/WhatsApp/e-mail jdou přes kalkulačku a přímé
`recordBillableUsage` se snapshotem; skutečné ceny jejich
poskytovatelů by vyžadovaly vlastní adaptéry.

## Rekonsiliace

`POST /api/admin/pricing/provider-costs/:usageEventId/reconcile`
updatuje pouze záznam nákladů (až po audit `pricing.provider_cost_reconciled`).
`usage_events.amount_czk` – tedy to, co zákazník zaplatil podle dohody
platné v okamžiku události – se nikdy nepřepočítává. Idempotence je
přes `UNIQUE(usage_event_id)`; opakovaná stejná dodávka webhooku
nákladový záznam nezduplikuje.

## Chybějící kurz a chybějící migrace

- Chybějící FX kurz: odhad řádku se vynechá a chyba
  `missing_fx:<kód>:<měna>->CZK` se uloží do snapshotu události.
  Finanční přehled takovou událost počítá bez této nákladové složky,
  ale počet událostí bez nákladového podkladu ukazuje zvlášť.
- Nenasazená migrace 031: ingest degraduje na legacy účtování
  s varováním v logu (viz `RBOARD_PRICING_ENGINE.md`).
