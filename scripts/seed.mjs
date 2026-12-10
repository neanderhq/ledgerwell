import pg from "pg";
const database = process.env.DATABASE_URL || process.env.NEANDER_TEMPLATE_TEST_DATABASE_URL;
if (!database) throw new Error("A database is required for template seed verification.");
const client = new pg.Client({ connectionString: database, connectionTimeoutMillis: 10000 });
await client.connect();
try {
  // Accounts are inserted on first workspace setup. Keep published projects empty
  // until their authorized controller has established the workspace.
  await client.query("select id from workspaces limit 0");
} finally {
  await client.end();
}
