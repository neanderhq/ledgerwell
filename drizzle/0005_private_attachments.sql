CREATE TABLE journal_attachments (
  workspace_id uuid NOT NULL,
  journal_id uuid NOT NULL,
  id uuid NOT NULL,
  name text NOT NULL,
  size integer NOT NULL CHECK (size BETWEEN 1 AND 5242880),
  sha256 char(64) NOT NULL,
  actor text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  stored_at timestamptz,
  PRIMARY KEY (workspace_id,journal_id,id),
  FOREIGN KEY (workspace_id,journal_id) REFERENCES journals(workspace_id,id),
  FOREIGN KEY (workspace_id,actor) REFERENCES members(workspace_id,uid)
);
