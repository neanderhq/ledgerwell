CREATE TABLE suppliers (
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  name text NOT NULL,
  PRIMARY KEY (workspace_id,id),
  UNIQUE (workspace_id,name)
);

ALTER TABLE open_items
  ADD COLUMN supplier_id uuid,
  ADD COLUMN invoice_on date,
  ADD COLUMN terms_days integer CHECK (terms_days BETWEEN 0 AND 365),
  ADD FOREIGN KEY (workspace_id,supplier_id) REFERENCES suppliers(workspace_id,id);

INSERT INTO suppliers (workspace_id,name)
SELECT DISTINCT workspace_id,counterparty FROM open_items WHERE kind='payable';

UPDATE open_items i
SET supplier_id=s.id, invoice_on=j.book_date
FROM suppliers s, journals j
WHERE i.kind='payable' AND s.workspace_id=i.workspace_id AND s.name=i.counterparty
  AND j.workspace_id=i.workspace_id AND j.id=i.id;

ALTER TABLE open_items ADD CHECK (
  (kind='receivable' AND supplier_id IS NULL AND invoice_on IS NULL AND terms_days IS NULL)
  OR (kind='payable' AND supplier_id IS NOT NULL AND invoice_on IS NOT NULL AND due_on>=invoice_on
      AND (terms_days IS NULL OR due_on=invoice_on+terms_days))
);
