ALTER TABLE journals ADD COLUMN rejected_at timestamptz;
ALTER TABLE journals ADD CONSTRAINT journals_posting_rejection_exclusive
  CHECK (posted_at IS NULL OR rejected_at IS NULL);
