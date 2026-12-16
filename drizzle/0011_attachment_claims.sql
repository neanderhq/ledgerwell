ALTER TABLE journal_attachments
  ADD COLUMN claim_token uuid,
  ADD COLUMN claim_expires_at timestamptz,
  ADD CONSTRAINT attachment_claim_fields_paired
    CHECK ((claim_token IS NULL) = (claim_expires_at IS NULL));
