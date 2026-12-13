-- 004 – původ dat i na klientech
-- Ostatní tabulky mají data_origin už od 001. Klient byl výjimka, takže nešlo
-- spolehlivě poznat demo účet od produkčního. Doplňujeme stejný sloupec.

ALTER TABLE clients
  ADD COLUMN IF NOT EXISTS data_origin text NOT NULL DEFAULT 'production'
    CHECK (data_origin IN ('production', 'mock'));

-- Zpětná kompatibilita: klient, který má demo asistenty nebo demo faktury,
-- byl vytvořen seedem, takže ho označíme jako demo.
UPDATE clients c
   SET data_origin = 'mock'
 WHERE c.data_origin = 'production'
   AND (
     EXISTS (SELECT 1 FROM assistants a WHERE a.client_id = c.id AND a.data_origin = 'mock')
     OR EXISTS (SELECT 1 FROM invoices i WHERE i.client_id = c.id AND i.data_origin = 'mock')
   );

CREATE INDEX IF NOT EXISTS clients_data_origin_idx ON clients (data_origin)
  WHERE data_origin = 'mock';
