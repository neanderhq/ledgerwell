ALTER TABLE accounts ADD COLUMN unapplied_receipts boolean NOT NULL DEFAULT false;
ALTER TABLE accounts ADD CHECK (NOT unapplied_receipts OR (kind = 'liability' AND NOT bank_account));
CREATE UNIQUE INDEX unapplied_receipts_account ON accounts(workspace_id) WHERE unapplied_receipts;

-- Give existing workspaces a dedicated account without repurposing an occupied code.
INSERT INTO accounts (workspace_id, code, name, kind, unapplied_receipts)
SELECT w.id, available.code, 'Unapplied customer receipts', 'liability', true
FROM workspaces w
CROSS JOIN LATERAL (
  SELECT n::text AS code
  FROM generate_series(2200, 2200 + (SELECT count(*) FROM accounts a WHERE a.workspace_id=w.id)) n
  WHERE NOT EXISTS (SELECT 1 FROM accounts a WHERE a.workspace_id=w.id AND a.code=n::text)
  ORDER BY n LIMIT 1
) available;

CREATE TABLE customer_receipts (
  workspace_id uuid NOT NULL,
  id uuid NOT NULL,
  counterparty text NOT NULL,
  reference text NOT NULL,
  amount_cents bigint NOT NULL CHECK (amount_cents > 0),
  PRIMARY KEY (workspace_id, id),
  FOREIGN KEY (workspace_id, id) REFERENCES journals(workspace_id, id)
);

ALTER TABLE item_settlements
  ADD COLUMN receipt_id uuid,
  DROP CONSTRAINT item_settlements_kind_check,
  ADD CHECK (kind IN ('payment', 'credit', 'receipt-allocation')),
  ADD CHECK ((receipt_id IS NOT NULL) = (kind = 'receipt-allocation')),
  ADD FOREIGN KEY (workspace_id, receipt_id) REFERENCES customer_receipts(workspace_id, id);
CREATE UNIQUE INDEX receipt_allocation_journal ON item_settlements(workspace_id, id) WHERE receipt_id IS NOT NULL;
CREATE INDEX item_settlements_by_receipt ON item_settlements(workspace_id, receipt_id) WHERE receipt_id IS NOT NULL;
