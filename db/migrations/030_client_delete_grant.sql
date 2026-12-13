-- 030 – smazání prázdného klienta
--
-- `DELETE /api/admin/clients/:id` je v API i v UI, ale role `rboard_app`
-- neměla na tabulce `clients` právo DELETE (migrace 001 udělila jen SELECT,
-- INSERT, UPDATE). Endpoint proto vždy skončil 500 „permission denied“.
-- Testovací sada to nezachytila, protože mazání klienta zkoušela jen
-- kaskádou přes `authPool`, ne přes HTTP.
--
-- Právo je bezpečné: RLS politika `clients_tenant` pustí DELETE jen
-- administrátorovi (`USING app_is_admin()`), tenant má vlastní řádek jen pro
-- čtení a kontaktní UPDATE. Ruční smazání navíc endpoint podmiňuje tím, že
-- klient nemá žádnou historii (spotřeba, faktury, hovory).
--
-- Migrace je idempotentní.

GRANT DELETE ON clients TO rboard_app;
