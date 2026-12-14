# RBoard – finanční rekonsiliace nákladů poskytovatele

Stav k 2026-12-14: větev `feature/commercial-production-readiness`.
**Není nasazeno na produkci.**

## Princip

Odhad interních nákladů (cenový engine, výchozí předpoklad hlasu
`0,10 USD/min` přes komponentu `vapi-voice-default`, příp. profil
asistenta) se eviduje při ingestu události. Skutečná cena hlášená
poskytovatelem (u Vapi `message.cost` / `costBreakdown.total`
v USD) se ukládá jako `actual_czk` přepočtená kurzem platným
k datu události. Skutečnost nikdy nepřepisuje odhad ani tržbu
zákazníka – obě hodnoty zůstávají zachovány vedle sebe
v `provider_cost_records` (`estimated_czk`, `actual_czk`,
`actual_amount`, `actual_currency`, `fx_rate`, `external_ref`,
`status`, `updated_at`).

Stavy záznamu: `estimated` (jen odhad), `actual` (obě hodnoty
z zprávy providera), `manual` (srovnáno ručně s kurzem/kontrolou),
`unconverted` (skutečnost v cizí měně bez použitelného kurzu –
částka v CZK se **nevymýšlí**). Variance = `actual − estimated`
pouze tam, kde obě hodnoty existují.

## Zpožděná skutečnost a duplicity

- Skutečnost došlá v ingest zprávě se zapíše rovnou (`actual`).
- Pozdější/zrušená oprava se srovná endpointem
  `POST /admin/pricing/provider-costs/:usageEventId/reconcile`
  `{actualAmount, actualCurrency, fxRate?, reason?}`. Záznam se
  upsertuje na `usage_event_id`, takže duplicitní report nevytvoří
  druhý řádek; tržba zákazníka (`usage_events.amount_czk`) se
  rekonsiliací nikdy nemění a kredit zákazníka se znovu nestrhává.
- Duplicitní webhook (stejný `call.id`) je idempotentní už při
  ingestu (claim řádku doručení) – usage ani náklad se nedublují.
- Chybějící skutečnost = záznam zůstává `estimated` a počítá se
  jako nesrovnaný; nic se nedopočítává z průměrů.

## Admin pohled

`GET /api/admin/pricing/reconciliation?from&to&provider&client_id&
assistant_id&status` (jen admin) vrací:

- `totals`: počet událostí, `estimated_czk`, `actual_czk`,
  `variance_czk`, počet `actual`, počet nesrovnaných
  (`estimated`/`unconverted`) a počet bez záznamu,
- `byStatus`: agregace podle statusu,
- `records`: nejnovějších 100 záznamů s klientem, asistentem,
  poskytovatelem, referencí a oběma částkami.

UI: karta „Rekonsiliace nákladů poskytovatele“ na stránce Cenový
engine (`/admin/cenovy-engine`) s filtry klient/poskytovatel/stav.
Stav rekonsiliace je i v readiness checklistu
(`GET /api/admin/pricing/readiness`).

Zákaznický portál náklady nikdy nevidí – rekonsiliační endpoint je
admin-only a v portálovém ledgeru se typy `provider_cost_*`
nadále skrývají.

## Testy

V `tests/production-readiness.test.ts`: odhad 25 Kč vs. skutečnost
50 Kč (variance +25, status `actual`), chybějící skutečnost
(`unconverted`/`estimated` počítána jako nesrovnaná), zpožděná
skutečnost přes reconcile se stejným výsledkem při opakování a
nezměněnou tržbou 100 Kč, filtr poskytovatele.
