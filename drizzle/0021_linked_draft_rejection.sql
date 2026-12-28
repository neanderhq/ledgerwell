ALTER TABLE journals DROP CONSTRAINT journals_workspace_id_reverses_key;
CREATE UNIQUE INDEX journals_active_reversal
  ON journals(workspace_id,reverses) WHERE rejected_at IS NULL AND reverses IS NOT NULL;

ALTER TABLE open_items ADD COLUMN rejected_at timestamptz,
  DROP CONSTRAINT open_items_workspace_id_kind_counterparty_reference_key;
CREATE UNIQUE INDEX open_items_active_reference
  ON open_items(workspace_id,kind,counterparty,reference) WHERE rejected_at IS NULL;

ALTER TABLE sales_tax_details ADD COLUMN rejected_at timestamptz,
  DROP CONSTRAINT sales_tax_details_workspace_id_source_reference_key;
CREATE UNIQUE INDEX sales_tax_details_active_reference
  ON sales_tax_details(workspace_id,source_reference) WHERE rejected_at IS NULL;

-- Release the business references while retaining the original linked records.
CREATE FUNCTION sync_rejected_journal_references() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE open_items SET rejected_at=NEW.rejected_at WHERE (workspace_id,id)=(NEW.workspace_id,NEW.id);
  UPDATE sales_tax_details SET rejected_at=NEW.rejected_at WHERE (workspace_id,item_id)=(NEW.workspace_id,NEW.id);
  RETURN NEW;
END;
$$;
CREATE TRIGGER sync_rejected_journal_references AFTER UPDATE OF rejected_at ON journals
  FOR EACH ROW WHEN (OLD.rejected_at IS DISTINCT FROM NEW.rejected_at)
  EXECUTE FUNCTION sync_rejected_journal_references();

ALTER TABLE journal_batches ADD COLUMN rejected_at timestamptz,
  ADD CONSTRAINT journal_batches_posting_rejection_exclusive CHECK (posted_at IS NULL OR rejected_at IS NULL),
  DROP CONSTRAINT journal_batches_workspace_id_source_file_hash_key;
CREATE UNIQUE INDEX journal_batches_active_file
  ON journal_batches(workspace_id,source,file_hash) WHERE rejected_at IS NULL;

-- Earlier imports used the source identity as the journal ID.
ALTER TABLE journal_batch_items ADD COLUMN source_journal_id uuid;
CREATE INDEX journal_batch_items_source
  ON journal_batch_items(workspace_id,(coalesce(source_journal_id,journal_id)));
