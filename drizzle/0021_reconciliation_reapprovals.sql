CREATE TABLE bank_reconciliation_reapprovals (
  workspace_id uuid NOT NULL,
  statement_id uuid NOT NULL,
  revision bigint GENERATED ALWAYS AS IDENTITY,
  approved_by text NOT NULL,
  approved_at timestamptz NOT NULL DEFAULT now(),
  snapshot jsonb NOT NULL,
  PRIMARY KEY (workspace_id, statement_id, revision),
  FOREIGN KEY (workspace_id, statement_id) REFERENCES bank_reconciliation_reports(workspace_id, statement_id),
  FOREIGN KEY (workspace_id, approved_by) REFERENCES members(workspace_id, uid)
);

CREATE VIEW bank_reconciliation_current_reports AS
SELECT r.workspace_id, r.statement_id, coalesce(latest.snapshot, r.snapshot) AS snapshot,
       latest.revision IS NOT NULL AS reapproved
FROM bank_reconciliation_reports r
LEFT JOIN LATERAL (
  SELECT a.revision, a.snapshot
  FROM bank_reconciliation_reapprovals a
  WHERE a.workspace_id = r.workspace_id AND a.statement_id = r.statement_id
  ORDER BY a.revision DESC
  LIMIT 1
) latest ON true;
