import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";

assert.ok(process.env.DATABASE_URL, "Set DATABASE_URL to the isolated test database.");
const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
const folder = await mkdtemp(join(tmpdir(), "ledgerwell-receipt-migrations-"));
const schemaPrefix = "receipt_test_" + randomUUID().replaceAll("-", "");
const fresh = schemaPrefix + "_fresh";
const upgraded = schemaPrefix + "_upgraded";
const apply = (schema, migrationsFolder = "drizzle") =>
  migrate(drizzle(client), { migrationsFolder, migrationsSchema: schema });
const history = async schema => (await client.query(
  `select hash, created_at from "${schema}".__drizzle_migrations order by id`,
)).rows;

try {
  await client.connect();
  const journal = JSON.parse(await readFile("drizzle/meta/_journal.json", "utf8"));
  const receiptIndex = journal.entries.findIndex(entry => entry.tag.endsWith("_customer_receipts"));
  assert.ok(receiptIndex > journal.entries.findIndex(entry => entry.tag === "0017_store_locations"));
  const billIndex = journal.entries.findIndex(entry => entry.tag.endsWith("_structured_bills"));
  assert.ok(billIndex > receiptIndex, "Preserve the applied receipt migration before structured bills");
  const openingIndex = journal.entries.findIndex(entry => entry.tag.endsWith("_opening_balances"));
  assert.ok(openingIndex > billIndex, "Opening balances must follow the structured bill migration.");
  const reconciliationIndex = journal.entries.findIndex(entry => entry.tag.endsWith("_reconciliation_reapprovals"));
  const rejectionIndex = journal.entries.findIndex(entry => entry.tag.endsWith("_linked_draft_rejection"));
  assert.ok(reconciliationIndex > openingIndex && rejectionIndex > reconciliationIndex,
    "Preserve the applied reconciliation migration before linked draft rejection.");
  const previous = journal.entries.slice(0, receiptIndex);
  await mkdir(join(folder, "meta"));
  await writeFile(join(folder, "meta", "_journal.json"), JSON.stringify({ ...journal, entries: previous }));
  for (const { tag } of previous) await copyFile(`drizzle/${tag}.sql`, join(folder, `${tag}.sql`));

  await client.query(`create schema "${fresh}"; set search_path to "${fresh}"`);
  await apply(fresh);
  const freshHistory = await history(fresh);
  assert.equal(freshHistory.length, journal.entries.length);

  await client.query(`create schema "${upgraded}"; set search_path to "${upgraded}"`);
  await apply(upgraded, folder);
  const previousHistory = await history(upgraded);
  assert.deepEqual(previousHistory, freshHistory.slice(0, receiptIndex));

  const workspace = randomUUID();
  const location = randomUUID();
  const statement = randomUUID();
  const existingJournal = randomUUID();
  const bill = randomUUID();
  const receipt = randomUUID();
  const exclusions = [{ reference: "Fictional duplicate" }];
  await client.query("insert into workspaces (id,name) values ($1,'Fictional workspace')", [workspace]);
  await client.query("insert into accounts (workspace_id,code,name,kind,bank_account) values ($1,'1000','Cash','asset',true),($1,'2200','Existing liability','liability',false)", [workspace]);
  await client.query("insert into members (workspace_id,uid,email,role) values ($1,'fixture','fixture@example.test','controller')", [workspace]);
  await client.query("insert into store_locations (workspace_id,id,name) values ($1,$2,'Fictional branch')", [workspace, location]);
  await client.query(
    "insert into journals (workspace_id,id,book_date,memo,created_by,location_id) values ($1,$2,'2027-01-01','Existing journal','fixture',$3)",
    [workspace, existingJournal, location],
  );
  await client.query(
    `insert into bank_statements (workspace_id,id,account_code,starts_on,ends_on,opening_cents,closing_cents,source_hash,imported_by,import_exclusions)
     values ($1,$2,'1000','2027-01-01','2027-01-31',0,0,'fixture','fixture',$3)`,
    [workspace, statement, JSON.stringify(exclusions)],
  );
  await client.query(
    "insert into journals (workspace_id,id,book_date,memo,created_by) values ($1,$2,'2027-01-05','Fictional bill','fixture'),($1,$3,'2027-01-06','Fictional receipt','fixture')",
    [workspace, bill, receipt],
  );
  await client.query(
    "insert into open_items (workspace_id,id,kind,counterparty,reference,due_on,amount_cents) values ($1,$2,'payable','Fictional supplier','BILL-1','2027-02-05',4500)",
    [workspace, bill],
  );

  const beforeBills = journal.entries.slice(0, billIndex);
  await writeFile(join(folder, "meta", "_journal.json"), JSON.stringify({ ...journal, entries: beforeBills }));
  for (const { tag } of beforeBills.slice(receiptIndex)) await copyFile(`drizzle/${tag}.sql`, join(folder, `${tag}.sql`));
  await apply(upgraded, folder);
  assert.deepEqual(await history(upgraded), freshHistory.slice(0, billIndex));
  await client.query(
    "insert into customer_receipts (workspace_id,id,counterparty,reference,amount_cents) values ($1,$2,'Fictional customer','RECEIPT-1',2500)",
    [workspace, receipt],
  );

  const beforeOpening = journal.entries.slice(0, openingIndex);
  await writeFile(join(folder, "meta", "_journal.json"), JSON.stringify({ ...journal, entries: beforeOpening }));
  for (const { tag } of beforeOpening.slice(receiptIndex)) await copyFile(`drizzle/${tag}.sql`, join(folder, `${tag}.sql`));
  await apply(upgraded, folder);
  assert.deepEqual(await history(upgraded), freshHistory.slice(0, openingIndex));
  const beforeRejection = journal.entries.slice(0, rejectionIndex);
  await writeFile(join(folder, "meta", "_journal.json"), JSON.stringify({ ...journal, entries: beforeRejection }));
  for (const { tag } of beforeRejection.slice(openingIndex)) await copyFile(`drizzle/${tag}.sql`, join(folder, `${tag}.sql`));
  await apply(upgraded, folder);
  assert.deepEqual(await history(upgraded), freshHistory.slice(0, rejectionIndex));
  const originalSnapshot = { balance: "4500" };
  const reapprovedSnapshot = { balance: "5000" };
  await client.query(
    "insert into bank_reconciliation_reports (workspace_id,statement_id,snapshot) values ($1,$2,$3)",
    [workspace, statement, originalSnapshot]);
  await client.query(
    "insert into bank_reconciliation_reapprovals (workspace_id,statement_id,approved_by,snapshot) values ($1,$2,'fixture',$3)",
    [workspace, statement, reapprovedSnapshot]);

  await apply(upgraded);
  assert.deepEqual(await history(upgraded), freshHistory);
  assert.deepEqual((await client.query(
    `select original.snapshot as original, current_report.snapshot as current, current_report.reapproved
     from bank_reconciliation_reports original
     join bank_reconciliation_current_reports current_report using (workspace_id,statement_id)
     where workspace_id=$1 and statement_id=$2`, [workspace, statement],
  )).rows, [{ original: originalSnapshot, current: reapprovedSnapshot, reapproved: true }]);
  assert.deepEqual((await client.query(
    "select opening_balance,location_id from journals where workspace_id=$1 and id=$2", [workspace, existingJournal],
  )).rows, [{ opening_balance: false, location_id: location }]);
  assert.deepEqual((await client.query(
    `select s.name,i.invoice_on::text,i.due_on::text,i.amount_cents::text,i.terms_days
     from open_items i join suppliers s on (s.workspace_id,s.id)=(i.workspace_id,i.supplier_id)
     where i.workspace_id=$1 and i.id=$2`, [workspace, bill],
  )).rows, [{ name: "Fictional supplier", invoice_on: "2027-01-05", due_on: "2027-02-05", amount_cents: "4500", terms_days: null }]);
  assert.deepEqual((await client.query(
    "select reference,amount_cents::text from customer_receipts where workspace_id=$1 and id=$2", [workspace, receipt],
  )).rows, [{ reference: "RECEIPT-1", amount_cents: "2500" }]);
  assert.deepEqual((await client.query(
    "select code,name,unapplied_receipts from accounts where workspace_id=$1 and code in ('2200','2201') order by code", [workspace],
  )).rows, [
    { code: "2200", name: "Existing liability", unapplied_receipts: false },
    { code: "2201", name: "Unapplied customer receipts", unapplied_receipts: true },
  ]);
  assert.deepEqual((await client.query(
    "select import_exclusions from bank_statements where workspace_id=$1 and id=$2", [workspace, statement],
  )).rows, [{ import_exclusions: exclusions }]);
  assert.deepEqual((await client.query(
    "select name from store_locations where workspace_id=$1 and id=$2", [workspace, location],
  )).rows, [{ name: "Fictional branch" }]);
  await client.query("update journals set rejected_at=now() where workspace_id=$1 and id=$2", [workspace, bill]);
  const replacementBill = randomUUID();
  await client.query(
    "insert into journals (workspace_id,id,book_date,memo,created_by) values ($1,$2,'2027-01-06','Corrected fictional bill','fixture')",
    [workspace, replacementBill]);
  await client.query(
    `insert into open_items (workspace_id,id,kind,counterparty,reference,due_on,amount_cents,supplier_id,invoice_on,terms_days)
     select workspace_id,$3,kind,counterparty,reference,due_on,amount_cents,supplier_id,invoice_on,terms_days
     from open_items where workspace_id=$1 and id=$2`, [workspace, bill, replacementBill]);
  assert.deepEqual((await client.query(
    `select id,rejected_at is not null as rejected from open_items where workspace_id=$1 and reference='BILL-1'
     order by rejected_at nulls last`, [workspace],
  )).rows, [{ id: bill, rejected: true }, { id: replacementBill, rejected: false }]);
  await apply(upgraded);
  assert.deepEqual(await history(upgraded), freshHistory);
  console.log("Fresh and upgraded migration histories match. Linked draft rejection preserves reconciliation history and releases a rejected bill reference.");
} finally {
  try {
    await client.query(`drop schema if exists "${fresh}" cascade; drop schema if exists "${upgraded}" cascade`);
  } finally {
    await client.end();
    await rm(folder, { recursive: true, force: true });
  }
}
