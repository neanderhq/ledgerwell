CREATE TABLE departments (
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  code text NOT NULL,
  name text NOT NULL,
  PRIMARY KEY (workspace_id,code)
);
ALTER TABLE journal_lines ADD COLUMN department_code text;
ALTER TABLE journal_lines ADD FOREIGN KEY (workspace_id,department_code) REFERENCES departments(workspace_id,code);
CREATE INDEX journal_lines_by_department ON journal_lines(workspace_id,department_code);

ALTER TABLE open_items ADD COLUMN reporting_vendor boolean NOT NULL DEFAULT false;
ALTER TABLE open_items ADD CHECK (kind='payable' OR NOT reporting_vendor);
ALTER TABLE item_settlements ADD COLUMN payment_method text CHECK (payment_method IN ('ach','check','card','third-party','other'));
ALTER TABLE item_settlements ADD CHECK (kind='payment' OR payment_method IS NULL);

CREATE TABLE sales_tax_details (
  workspace_id uuid NOT NULL,
  item_id uuid NOT NULL,
  regime text NOT NULL CHECK (regime='us-sales-tax-source-v1'),
  jurisdiction text NOT NULL,
  source_reference text NOT NULL,
  taxable_cents bigint NOT NULL CHECK (taxable_cents >= 0),
  amount_cents bigint NOT NULL CHECK (amount_cents > 0),
  PRIMARY KEY (workspace_id,item_id),
  FOREIGN KEY (workspace_id,item_id) REFERENCES open_items(workspace_id,id),
  UNIQUE (workspace_id,source_reference)
);

INSERT INTO accounts (workspace_id,code,name,kind)
SELECT id,'2300','Sales tax payable','liability' FROM workspaces
ON CONFLICT DO NOTHING;

INSERT INTO departments (workspace_id,code,name)
SELECT w.id,d.code,d.name FROM workspaces w CROSS JOIN
(VALUES ('FIN','Finance'),('OPS','Operations'),('ENG','Engineering'),('SAL','Sales')) AS d(code,name)
ON CONFLICT DO NOTHING;
