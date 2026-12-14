# rBoard – připravenost k produkčnímu nasazení (14. 12. 2026)

> Verdikt a blokátory. Důkazy a čísla jsou v `RBOARD_TEST_RESULTS.md`,
> provozní postupy v `RBOARD_OPERATIONAL_RUNBOOK.md`.

## Verdikt

**rBoard je připravený na nasazení na cílový server s omezeným funkčním
rozsahem (administrace, portál, rozpočty, příjem Vapi hovorů), ale není
připravený na živý provoz s reálnými zákazníky, dokud nejsou uzavřeny
blokátory níže.** Aplikační jádro je testy dobře kryté (427/427) a
bezpečnostní model (RLS, tenant izolace, fail-closed webhook) je ověřený;
chybí především reálné nasazení, živé Vapi credentials a ověření proti
skutečnému provozu poskytovatele.

## Blokátory podle typu

### A. Vyžadují autorizaci provozovatele (nelze uzavřít z kódu)

1. **Cílový server a veřejná adresa** — doména, DNS, veřejné 80/443, TLS
   přes Caddy (`deploy/Caddyfile`). Na tomto serveru neexistuje žádná
   instance; nasazení „naslepo" se výslovně nesmí dělat (`AGENTS.md`).
2. **Vapi credentials a konfigurace na straně Vapi** — privátní klíč,
   HMAC credential typu „default" (viz Vapi dokument), `server.credentialId`,
   server URL, `serverMessages`, mapování `assistants.external_id`
   a-ID telefonních čísel. Bez toho webhook správně vrací 503 a pauza
   asistenta „not_configured".
3. **Živý testovací hovor** na dedikovaného testovacího asistenta a ověření:
   příjem `end-of-call-report`, přepis, nahrávka přes proxy, pauza/obnovení
   při vyčerpání rozpočtu. Žádný živý webhook v historii nikdy nedorazil.
4. **Produkční hesla a bootstrap administrátora** (`scripts/gen-env.sh`,
   `.env` s právy 600 na cílovém serveru).

### B. Chybějící kód (funkce vědomě neexistují)

5. **Živý adaptér pro SMS** — pouze simulátor; v produkci vrací 503
   „SMS brána není nakonfigurovaná". (`server/sms.ts`, `adapter_ready=false`.)
6. **Živý adaptér pro WhatsApp** — pouze simulátor (Meta Cloud API není napojený).
7. **Reálné odchozí hovory** — pouze simulátor; `outbound_calls.call_id`
   zůstává vždy `NULL`, Vapi se pro odchozí hovor nevolá.
8. **Generování měsíčních faktur** — worker stub. Faktury lze evidovat a
   označovat zaplacené, ale měsíční vystavení musí provozovatel dělat ručně,
   dokud nebude implementované.
9. **E-mailové notifikace** — worker jen loguje.

Tyto body nejsou závady k „opravě přepínačem" — bez adaptéru se funkce
nesmí hlásit jako provozuschopné a kód to takto drží (`adapter_ready`).

### C. Ověřit na cílovém prostředí před ostrým provozem

10. **PostgreSQL 15** — produkční compose pinuje `postgres:15-alpine`.
    Zdejší testy běžely na PG 18.7 (lokální instalace hostitele nemá PG).
    Před nasazením přeběhnout plnou sadu proti PG 15 v Docker stacku.
11. **Docker stack end-to-end na cíli** — v této relaci nebyl stack spuštěný
    (historická validace z 11. 12. 2026 pochází z jiného prostředí).
    Použít `scripts/preflight.sh`, `scripts/deploy.sh`, `scripts/prod-smoke.py`.
12. **Záloha a obnova na cíli** — mechanika je ověřená lokálně (dump ověřen
    `pg_restore --list`, SHA256, obnova zachovala granty `rboard_app`), ale
    pravidlo „obnova jen jako `rboard_auth`, nikdy superuser" a cron/timer
    je nutné nastavit a jednou vyzkoušet obnovu do scratch databáze na cíli.
13. **Worker musí běžet** (`RBOARD_WORKER_ENABLED=true` v samostatné službě;
    compose to tak má). Bez workeru se neprovedou opakování webhooků ani
    synchronizace asistentů — `/readyz` při zpožděné frontě vrací 503.
14. **Webhook timeout a retries na straně Vapi** — viz rizika ve
    `RBOARD_VAPI_INTEGRATION_READINESS.md` (synchronní zpracování před 200,
    okno tolerance podpisu vs. backoff plán).

## Co je připravené (ověřené v této relaci)

- Migrace transakční a idempotentní (30/30 na čerstvé databázi; test v `ops.test.ts`).
- RLS třírolový model; přímé čtení jako `rboard_app` cizí data nevidí (`db-isolation.test.ts`).
- Tenant izolace na API i v DB; portál neposílá nákupní ceny/marži ani interní pole (`portal-security.test.ts` + smoke).
- Rozpočet v haléřích, post-budget pozastavení přes outbox s ověřením u Vapi; selhání naplánuje novou úlohu.
- Webhook fail-closed: bez tajemství 503, špatný podpis 401, replay okno 5 min, idempotence dodávek.
- Záloha/obnova skripty (`scripts/backup.sh`, `scripts/restore.sh`, `post-restore.sql`) včetně pojistek proti obnově superuserem.
- Nasazovací skripty: `gen-env.sh`, `preflight.sh`, `deploy.sh` (záloha → build → start → healthchecky → rollback), `prod-smoke.py`.
- Build, oba typechecky a lint po opravách z této relace zelené; 427 testů zelených.

## Doporučené pořadí před ostrým provozem

1. Vybrat cílový server + doménu; DNS a TLS (Caddy) — samostatné povolení.
2. Založit Vapi organizaci/assistanty pro testovacího klienta; nastavit
   server URL, HMAC credential (defaultní nastavení), `credentialId`,
   `serverMessages = [status-update, end-of-call-report, transcript, hang]`.
3. Nasadit stack (PG 15), přeběhnout `prod-smoke.py`, provést restore drill.
4. Testovací hovor + kontrola `webhook_deliveries`, přepisu a nahrávky;
   simulovat vyčerpání rozpočtu a ověřit pauzu/obnovení u Vapi.
5. Rozhodnout rozsah 1. vlny: bez SMS/WhatsApp/odchozích hovorů a s ručním
   vystavováním faktur, nebo nejprve dopsat chybějící adaptéry.
