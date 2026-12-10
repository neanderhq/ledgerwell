CREATE TABLE workspaces (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  locked_through date
);
CREATE TABLE members (
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  uid text NOT NULL UNIQUE,
  email text NOT NULL,
  role text NOT NULL CHECK (role IN ('controller','reviewer','preparer')),
  PRIMARY KEY (workspace_id, uid),
  UNIQUE (workspace_id, email)
);
CREATE TABLE accounts (
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  code text NOT NULL,
  name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('asset','liability','equity','income','expense')),
  PRIMARY KEY (workspace_id, code)
);
CREATE TABLE journals (
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  id uuid NOT NULL,
  book_date date NOT NULL,
  memo text NOT NULL,
  created_by text NOT NULL,
  posted_by text,
  posted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  reverses uuid,
  PRIMARY KEY (workspace_id,id),
  FOREIGN KEY (workspace_id,created_by) REFERENCES members(workspace_id,uid),
  FOREIGN KEY (workspace_id,posted_by) REFERENCES members(workspace_id,uid),
  FOREIGN KEY (workspace_id,reverses) REFERENCES journals(workspace_id,id),
  UNIQUE (workspace_id,reverses),
  CHECK ((posted_at IS NULL) = (posted_by IS NULL)),
  CHECK (posted_by IS NULL OR posted_by <> created_by)
);
CREATE INDEX journals_by_date ON journals(workspace_id,book_date,id);
CREATE TABLE journal_lines (
  workspace_id uuid NOT NULL,
  journal_id uuid NOT NULL,
  line_no integer NOT NULL,
  account_code text NOT NULL,
  amount_cents bigint NOT NULL CHECK (amount_cents <> 0),
  PRIMARY KEY (workspace_id,journal_id,line_no),
  FOREIGN KEY (workspace_id,journal_id) REFERENCES journals(workspace_id,id),
  FOREIGN KEY (workspace_id,account_code) REFERENCES accounts(workspace_id,code)
);
CREATE INDEX journal_lines_by_account ON journal_lines(workspace_id,account_code);
CREATE TABLE audit_events (
  workspace_id uuid NOT NULL,
  id bigint GENERATED ALWAYS AS IDENTITY,
  actor text NOT NULL,
  action text NOT NULL,
  target text NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id,id),
  FOREIGN KEY (workspace_id,actor) REFERENCES members(workspace_id,uid)
);
