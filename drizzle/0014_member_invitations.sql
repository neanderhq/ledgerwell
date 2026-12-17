CREATE TABLE member_invitations (
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  email text PRIMARY KEY CHECK (email = lower(email)),
  role text NOT NULL CHECK (role IN ('reviewer','preparer','department-reader')),
  department_code text,
  invited_by text NOT NULL,
  FOREIGN KEY (workspace_id,department_code) REFERENCES departments(workspace_id,code),
  FOREIGN KEY (workspace_id,invited_by) REFERENCES members(workspace_id,uid),
  CHECK ((role='department-reader')=(department_code IS NOT NULL))
);

CREATE TABLE email_link_sessions (
  digest text PRIMARY KEY,
  expires_at timestamptz NOT NULL
);
