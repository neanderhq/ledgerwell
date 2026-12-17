ALTER TABLE journals ADD COLUMN bank_categorization boolean NOT NULL DEFAULT false;

ALTER TABLE statement_lines
  ADD COLUMN categorization_journal_id uuid,
  ADD UNIQUE (workspace_id, categorization_journal_id),
  ADD FOREIGN KEY (workspace_id, categorization_journal_id) REFERENCES journals(workspace_id,id);
