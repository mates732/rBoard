-- ---------------------------------------------------------------------------
-- 033: adjustments – nový druh 'refund' (migrace 032 ho používá v ledgeru,
-- ale tabulka financial_adjustments z 031 ho v CHECK omezení neměla).
-- Pouze rozšíření CHECK omezení; existující řádky se nemění.
-- ---------------------------------------------------------------------------
ALTER TABLE financial_adjustments
  DROP CONSTRAINT IF EXISTS financial_adjustments_kind_check;
ALTER TABLE financial_adjustments
  ADD CONSTRAINT financial_adjustments_kind_check
  CHECK (kind IN ('credit','debit','waiver','correction','refund'));
