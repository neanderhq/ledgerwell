CREATE TABLE bank_rules (
  workspace_id uuid NOT NULL,
  id uuid NOT NULL,
  account_code text NOT NULL,
  name text NOT NULL,
  statement_text text NOT NULL,
  journal_text text NOT NULL,
  date_window smallint NOT NULL CHECK (date_window BETWEEN 0 AND 7),
  enabled boolean NOT NULL DEFAULT true,
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, account_code, statement_text),
  FOREIGN KEY (workspace_id, account_code) REFERENCES accounts(workspace_id, code)
);
