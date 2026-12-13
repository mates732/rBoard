-- 016 – výsledek hovoru může být zatím neznámý
--
-- `calls.outcome` bylo NOT NULL, protože hovory vznikaly jen z ručního zápisu
-- nebo z dokončené ukázky. Webhook ale legitimně doručí `status-update`
-- s `in-progress` dřív, než je výsledek znám. Vymyslet v tu chvíli „answered“
-- by znamenalo tvrdit něco, co poskytovatel ještě neřekl.
--
-- Proto je `outcome` nově nullable a NULL znamená přesně to: hovor ještě
-- neskončil (nebo poskytovatel výsledek nedodal). Až dorazí `end-of-call-report`,
-- hodnota se doplní. Oprávnění a pohledy se nemění.

ALTER TABLE calls ALTER COLUMN outcome DROP NOT NULL;

COMMENT ON COLUMN calls.outcome IS
  'Výsledek hovoru. NULL = hovor neskončil nebo poskytovatel výsledek nedodal (nevymýšlíme).';
