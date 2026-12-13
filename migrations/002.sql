ALTER TABLE ledger_heads ADD COLUMN IF NOT EXISTS record_count integer NOT NULL DEFAULT 0 CHECK (record_count >= 0);
UPDATE ledger_heads h
SET record_count = (
  SELECT count(*)
  FROM ledger_records r
  WHERE r.owner = h.owner AND r.ledger_id = h.ledger_id
)
WHERE NOT EXISTS (SELECT 1 FROM ledger_schema WHERE version = 2);
INSERT INTO ledger_schema(version) VALUES(2) ON CONFLICT DO NOTHING;
