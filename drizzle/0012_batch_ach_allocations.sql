ALTER TABLE item_settlements
  DROP CONSTRAINT item_settlements_pkey,
  ADD PRIMARY KEY (workspace_id, id, item_id);
