CREATE TABLE journal_batches (
  workspace_id uuid NOT NULL,
  id uuid NOT NULL,
  source text NOT NULL,
  file_hash text NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  posted_by text,
  posted_at timestamptz,
  PRIMARY KEY (workspace_id,id),
  UNIQUE (workspace_id,source,file_hash),
  FOREIGN KEY (workspace_id,created_by) REFERENCES members(workspace_id,uid),
  FOREIGN KEY (workspace_id,posted_by) REFERENCES members(workspace_id,uid),
  CHECK ((posted_at IS NULL) = (posted_by IS NULL)),
  CHECK (posted_by IS NULL OR posted_by <> created_by)
);
CREATE TABLE journal_batch_items (
  workspace_id uuid NOT NULL,
  batch_id uuid NOT NULL,
  journal_id uuid NOT NULL,
  PRIMARY KEY (workspace_id,journal_id),
  FOREIGN KEY (workspace_id,batch_id) REFERENCES journal_batches(workspace_id,id),
  FOREIGN KEY (workspace_id,journal_id) REFERENCES journals(workspace_id,id)
);
CREATE INDEX journal_batch_items_by_batch ON journal_batch_items(workspace_id,batch_id);
