ALTER TABLE bank_statements
  ADD COLUMN voided_at timestamptz,
  ADD COLUMN voided_by text,
  ADD COLUMN void_reason text,
  ADD COLUMN voided_lines jsonb,
  ADD FOREIGN KEY (workspace_id,voided_by) REFERENCES members(workspace_id,uid),
  ADD CHECK (
    (voided_at IS NULL AND voided_by IS NULL AND void_reason IS NULL AND voided_lines IS NULL)
    OR (voided_at IS NOT NULL AND voided_by IS NOT NULL AND void_reason IS NOT NULL
        AND voided_lines IS NOT NULL AND voided_by <> imported_by AND reconciled_at IS NULL)
  ),
  DROP CONSTRAINT bank_statements_workspace_id_account_code_starts_on_ends_on_key;

CREATE UNIQUE INDEX bank_statements_live_dates
  ON bank_statements(workspace_id,account_code,starts_on,ends_on)
  WHERE voided_at IS NULL;
