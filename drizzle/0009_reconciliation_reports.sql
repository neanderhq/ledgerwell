CREATE TABLE bank_reconciliation_reports (
  workspace_id uuid NOT NULL,
  statement_id uuid NOT NULL,
  snapshot jsonb NOT NULL,
  PRIMARY KEY (workspace_id,statement_id),
  FOREIGN KEY (workspace_id,statement_id) REFERENCES bank_statements(workspace_id,id)
);
