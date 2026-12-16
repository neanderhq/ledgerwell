ALTER TABLE journals
  ADD COLUMN rejected_at timestamptz,
  ADD CONSTRAINT journals_posting_rejection_exclusive CHECK (posted_at IS NULL OR rejected_at IS NULL);

-- Serialize attachment publication with posting or rejection, including writes from older revisions.
CREATE FUNCTION guard_closed_journal_attachment() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  posting timestamptz;
  rejection timestamptz;
BEGIN
  SELECT posted_at, rejected_at INTO posting, rejection FROM journals
    WHERE workspace_id = NEW.workspace_id AND id = NEW.journal_id
    FOR SHARE;
  IF posting IS NOT NULL OR rejection IS NOT NULL THEN
    RAISE EXCEPTION 'This journal is closed to new attachments.'
      USING ERRCODE = '23514', CONSTRAINT = 'journal_attachment_open_for_upload';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER journal_attachment_reservation_guard
  BEFORE INSERT ON journal_attachments
  FOR EACH ROW EXECUTE FUNCTION guard_closed_journal_attachment();

CREATE TRIGGER journal_attachment_finalization_guard
  BEFORE UPDATE OF stored_at ON journal_attachments
  FOR EACH ROW WHEN (OLD.stored_at IS NULL AND NEW.stored_at IS NOT NULL)
  EXECUTE FUNCTION guard_closed_journal_attachment();
