CREATE TABLE store_locations (
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  name text NOT NULL,
  PRIMARY KEY (workspace_id,id),
  UNIQUE (workspace_id,name)
);

ALTER TABLE journals ADD COLUMN location_id uuid;
ALTER TABLE journals ADD FOREIGN KEY (workspace_id,location_id) REFERENCES store_locations(workspace_id,id);
CREATE INDEX journals_by_location ON journals(workspace_id,location_id,book_date) WHERE location_id IS NOT NULL;
