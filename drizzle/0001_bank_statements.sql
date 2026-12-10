ALTER TABLE accounts ADD COLUMN bank_account boolean NOT NULL DEFAULT false;
UPDATE accounts SET bank_account = true WHERE code IN ('1000', '2100');

CREATE TABLE bank_statements (
  workspace_id uuid NOT NULL,
  id uuid NOT NULL,
  account_code text NOT NULL,
  starts_on date NOT NULL,
  ends_on date NOT NULL,
  opening_cents bigint NOT NULL,
  closing_cents bigint NOT NULL,
  source_hash text NOT NULL,
  imported_by text NOT NULL,
  reconciled_by text,
  reconciled_at timestamptz,
  PRIMARY KEY (workspace_id,id),
  UNIQUE (workspace_id,id,account_code),
  UNIQUE (workspace_id,account_code,starts_on,ends_on),
  FOREIGN KEY (workspace_id,account_code) REFERENCES accounts(workspace_id,code),
  FOREIGN KEY (workspace_id,imported_by) REFERENCES members(workspace_id,uid),
  FOREIGN KEY (workspace_id,reconciled_by) REFERENCES members(workspace_id,uid),
  CHECK (starts_on <= ends_on),
  CHECK ((reconciled_by IS NULL) = (reconciled_at IS NULL)),
  CHECK (reconciled_by IS NULL OR reconciled_by <> imported_by)
);

CREATE TABLE statement_lines (
  workspace_id uuid NOT NULL,
  statement_id uuid NOT NULL,
  account_code text NOT NULL,
  reference text NOT NULL,
  bank_date date NOT NULL,
  description text NOT NULL,
  amount_cents bigint NOT NULL CHECK (amount_cents <> 0),
  journal_id uuid,
  journal_line_no integer,
  PRIMARY KEY (workspace_id,account_code,reference),
  UNIQUE (workspace_id,journal_id,journal_line_no),
  FOREIGN KEY (workspace_id,statement_id,account_code)
    REFERENCES bank_statements(workspace_id,id,account_code),
  FOREIGN KEY (workspace_id,journal_id,journal_line_no)
    REFERENCES journal_lines(workspace_id,journal_id,line_no),
  CHECK ((journal_id IS NULL) = (journal_line_no IS NULL))
);
CREATE INDEX statement_lines_by_statement ON statement_lines(workspace_id,statement_id,bank_date);
