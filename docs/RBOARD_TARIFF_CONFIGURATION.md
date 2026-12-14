# RBOARD_TARIFF_CONFIGURATION

Jak nastavit tarif a dohodu zákazníka tak, aby účtování odpovídalo tomu,
co bylo s klientem sjednáno – a aby pozdější editace tarifu historické
účtování nepřepsala.

## Tarif (`tariffs`, `tariff_lines`, `tariff_versions`)

Tarif je produkt, ne vztah s klientem:

- `commercial_model`: `subscription | prepaid | payg | enterprise | custom`
- `monthly_fee`, `setup_fee`, měna tarifu,
- poplatky za asistenty: `included_assistants` + `extra_assistant_fee`,
- řádky podle dimenze (`voice_minutes`, `sms`, `whatsapp_messages`,
  `email`, …): jednotka, `included_quantity` v ceně měsíčně,
  `overage_unit_price` nad limit, měna řádku, minimální měsíční
  závazek řádku,
- `minimum_monthly_commitment` tarifu jako celku,
- `status` (`draft|active|archived`) a `version`.

Vytvoření tarifu i každá jeho úprava ukládá snapshot dané verze do
`tariff_versions`. Duplikování tarifu vytváří `-copy` v režimu `draft`
– nový tarif nikdy nezačne účtovat „omylem“.

## Dohoda zákazníka (`customer_agreements`)

Dohoda váže klienta na konkrétní **verzi** tarifu:

- `tariff_version` se kopíruje z tarifu v okamžiku založení. Pozdější
  editace tarifu dohodu tiše nepřepíše – portál i ingest dál čtou
  řádky ze snapshotu verze dohody. Nová verze tarifu se klientovi
  přiřadí až novou dohodou,
- `effective_from` / `expires_at` vymezují účinnost; aktivní je právě
  jedna dohoda na klienta (částečný unikát). Založení nové dohody
  předchozí aktivní označí `expired` – historie zůstává a události
  na ni napojené se nepřepisují,
- `custom_monthly_fee` – individuální měsíční poplatek místo tarifního
  (prázdné = tarifní),
- `discount_percent` – sleva aplikovaná na nadlimitní cenu,
- `overrides` – individuální přepsání řádků tarifu, klíčované dimenzí,
  např. `{"voice_minutes": {"included_quantity": 120, "unit_price": 5}}`.
  Override má přednost před řádkem tarifu, ale dohoda i tarif dál
  zůstávají jako základ ve snapshotu události.

## Postup nastavení

1. **Komponenty nákladů** a kurzy (viz `RBOARD_DYNAMIC_COST_ARCHITECTURE.md`).
2. **Tarif**: založit v `draft`, vyplnit měsíční poplatek a řádky,
   přepnout na `active`. Změna už aktivního tarifu založí novou verzi,
   ale existujícím dohodám se účtování nezmění.
3. **Dohodu**: vybrat klienta a tarif, nastavit účinnost, slevu
   a případné overrides. Od data účinnosti se události účtují podle
   dohody; předchozí aktivní dohoda se ukončí.
4. **Kontrola v portálu**: přihlásit se jako klient – `Váš tarif`
   na stránce Rozpočet ukazuje tarif, included/použito/zbývá
   a cenu nad limit. Admin vidí plnou ekonomiku v sekci
   Cenový engine → Finanční přehled.

## Příklad (test „A“ v `tests/pricing-engine.test.ts`)

Tarif: 990 Kč/měsíc, 60 minut v ceně, nad limit 6 Kč/min.
Hovor 60 minut → tržba 0 Kč (v paušálu). Dalších 10 minut → 60 Kč.
Hovor, který limit zčásti překročí (použito 5 z 10, included 5), platí
jen přesah: 5 × cena nad limit, se slevou dohody násobenou
`(1 − discount/100)`.

## Co tarif neřeší

Bez dohody tarif klienta neovlivňuje – platí legacy rozpočtové sazby.
Změna tarifu smí provádět jen administrátor; klient přes
`/api/portal/commercial` tarif jen čte a jen svůj vlastní.
