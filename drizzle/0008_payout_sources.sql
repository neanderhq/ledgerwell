CREATE TABLE statement_payout_sources (
  workspace_id uuid NOT NULL,
  account_code text NOT NULL,
  reference text NOT NULL,
  journal_id uuid NOT NULL,
  line_no integer NOT NULL,
  PRIMARY KEY (workspace_id,journal_id,line_no),
  FOREIGN KEY (workspace_id,account_code,reference)
    REFERENCES statement_lines(workspace_id,account_code,reference),
  FOREIGN KEY (workspace_id,journal_id,line_no)
    REFERENCES journal_lines(workspace_id,journal_id,line_no)
);
CREATE INDEX statement_payout_sources_by_bank_line
  ON statement_payout_sources(workspace_id,account_code,reference);
