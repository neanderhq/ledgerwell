CREATE TABLE open_items (
  workspace_id uuid NOT NULL,
  id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('receivable','payable')),
  counterparty text NOT NULL,
  reference text NOT NULL,
  due_on date NOT NULL,
  amount_cents bigint NOT NULL CHECK (amount_cents > 0),
  PRIMARY KEY (workspace_id,id),
  UNIQUE (workspace_id,kind,counterparty,reference),
  FOREIGN KEY (workspace_id,id) REFERENCES journals(workspace_id,id)
);

CREATE TABLE item_settlements (
  workspace_id uuid NOT NULL,
  id uuid NOT NULL,
  item_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('payment','credit')),
  amount_cents bigint NOT NULL CHECK (amount_cents > 0),
  PRIMARY KEY (workspace_id,id),
  FOREIGN KEY (workspace_id,id) REFERENCES journals(workspace_id,id),
  FOREIGN KEY (workspace_id,item_id) REFERENCES open_items(workspace_id,id)
);
CREATE INDEX item_settlements_by_item ON item_settlements(workspace_id,item_id);
