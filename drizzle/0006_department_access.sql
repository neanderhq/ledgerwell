ALTER TABLE members DROP CONSTRAINT members_role_check;
ALTER TABLE members ADD CHECK (role IN ('controller','reviewer','preparer','department-reader'));
ALTER TABLE members ADD COLUMN department_code text;
ALTER TABLE members ADD COLUMN active boolean NOT NULL DEFAULT true;
ALTER TABLE members ADD FOREIGN KEY (workspace_id,department_code) REFERENCES departments(workspace_id,code);
ALTER TABLE members ADD CHECK ((role='department-reader')=(department_code IS NOT NULL));
