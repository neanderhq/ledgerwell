import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import migrationJournal from "../drizzle/meta/_journal.json" with { type: "json" };

const connectionString = process.env.LEDGERWELL_TEST_DATABASE_URL;

test("independent rejection prevents posting and clears the period close blocker", {
  skip: !connectionString && "Requires the isolated CI database",
}, async (t) => {
  const auth = `data:text/javascript,${encodeURIComponent(`
    let actor;
    export function setActor(member) { actor = member; }
    export async function signedIn() { return actor; }
    export const addMember = null, requestEmailLink = null, setMemberAccess = null,
      setup = null, signIn = null, signInWithLink = null, signOut = null;
  `)}`;
  const storage = `data:text/javascript,${encodeURIComponent(`
    const files = new Map();
    let afterSave;
    export let saves = 0;
    export function afterNextSave(callback) { afterSave = callback; }
    export class Storage {
      bucket(name) {
        return { file(path) {
          const key = name + "/" + path;
          return {
            async save(bytes) {
              saves++;
              files.set(key, Buffer.from(bytes));
              const callback = afterSave;
              afterSave = undefined;
              await callback?.();
            },
            async download() { return [files.get(key)]; },
          };
        } };
      }
    }
  `)}`;
  // Replace identity and object storage locally, and resolve the app's TypeScript imports in Node.
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "@/server/auth") return nextResolve(auth, context);
      if (specifier === "@google-cloud/storage") return nextResolve(storage, context);
      if (specifier.startsWith("@/")) {
        return nextResolve(new URL(`../${specifier.slice(2)}.ts`, import.meta.url).href, context);
      }
      if (context.parentURL?.endsWith(".ts") && /^\.{1,2}\//.test(specifier)) {
        return nextResolve(`${specifier}.ts`, context);
      }
      return nextResolve(specifier, context);
    },
  });
  t.after(() => hooks.deregister());

  const { GET, POST } = await import("../app/api/ledger/[action]/route.ts");
  const { GET: download, POST: upload } = await import("../app/api/evidence/[journal]/[id]/route.ts");
  const { db, transaction } = await import("../server/db.ts");
  const { seedAccounts } = await import("../server/ledger.ts");
  const { setActor } = await import(auth);
  const evidenceStorage = await import(storage);
  const schema = `journal_rejection_${randomUUID().replaceAll("-", "")}`;
  const databaseUrl = new URL(connectionString);
  const options = databaseUrl.searchParams.get("options") ?? "";
  databaseUrl.searchParams.set("options", `${options} -c search_path=${schema}`.trim());
  process.env.DATABASE_URL = databaseUrl.href;
  process.env.NEANDER_STORAGE_BUCKET = "test-evidence";
  const pool = db();
  await pool.query(`create schema ${schema}`);
  t.after(async () => {
    try {
      await pool.query(`drop schema ${schema} cascade`);
    } finally {
      await pool.end();
    }
  });

  const legacyMigrations = await mkdtemp(join(tmpdir(), "ledgerwell-migrations-"));
  t.after(() => rm(legacyMigrations, { recursive: true, force: true }));
  const entries = migrationJournal.entries.filter(entry => entry.idx < 7);
  await mkdir(join(legacyMigrations, "meta"));
  await writeFile(join(legacyMigrations, "meta", "_journal.json"), JSON.stringify({ ...migrationJournal, entries }));
  await Promise.all(entries.map(({ tag }) => copyFile(join("drizzle", `${tag}.sql`), join(legacyMigrations, `${tag}.sql`))));
  const database = drizzle(pool);
  await migrate(database, { migrationsFolder: legacyMigrations, migrationsSchema: schema });

  const workspace = randomUUID();
  const date = "2026-09-30";
  const nextDate = "2026-10-01";
  const item = randomUUID();
  const invoice = {
    id: item, kind: "receivable", counterparty: "Test customer", reference: "INV-1",
    account: "4000", date: nextDate, due: nextDate, amount: "10.00",
  };
  const legacyInvoice = { ...invoice, id: randomUUID(), reference: "LEGACY-1" };
  const legacyPayment = { id: randomUUID(), item, kind: "payment", account: "1000", date: nextDate, amount: "10.00" };
  const actors = Object.fromEntries(["controller", "preparer", "reviewer"].map(role => [role, {
    uid: randomUUID(), workspace_id: workspace, role,
  }]));
  await transaction(async client => {
    await client.query("insert into workspaces (id,name) values ($1,'Test workspace')", [workspace]);
    for (const { uid, role } of Object.values(actors)) {
      await client.query("insert into members (workspace_id,uid,email,role) values ($1,$2,$3,$4)",
        [workspace, uid, `${role}@example.test`, role]);
    }
    await seedAccounts(client, workspace);
    // These control-account journals predate the rejection column and have no links.
    for (const [id, memo, account, controlCents] of [
      [legacyInvoice.id, `Invoice ${legacyInvoice.reference} · ${legacyInvoice.counterparty}`, "4000", 1000],
      [legacyPayment.id, `Payment for ${invoice.reference}`, "1000", -1000],
    ]) {
      await client.query("insert into journals (workspace_id,id,book_date,memo,created_by) values ($1,$2,$3,$4,$5)",
        [workspace, id, nextDate, memo, actors.preparer.uid]);
      await client.query(
        "insert into journal_lines (workspace_id,journal_id,line_no,account_code,amount_cents) values ($1,$2,1,'1100',$3),($1,$2,2,$4,$5)",
        [workspace, id, controlCents, account, -controlCents]);
    }
  });
  await migrate(database, { migrationsFolder: "drizzle", migrationsSchema: schema });

  const origin = "http://localhost";
  async function request(path, role, data, status = 200) {
    setActor(actors[role]);
    const init = data === undefined ? undefined : {
      method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(data),
    };
    const handler = init ? POST : GET;
    const url = new URL(`${origin}/api/ledger/${path}`);
    const action = url.pathname.split("/").at(-1);
    const response = await handler(new Request(url, init), { params: Promise.resolve({ action }) });
    const body = await response.json();
    assert.equal(response.status, status, `${path} as ${role}: ${JSON.stringify(body)}`);
    return body;
  }

  const id = randomUUID();
  const lines = [{ account: "1000", amount: "10.00" }, { account: "3000", amount: "-10.00" }];
  await request("draft", "preparer", {
    id, date, memo: "Opening balance draft", lines,
  }, 201);
  const evidence = "Evidence";
  const attachment = { id: randomUUID(), name: "support.txt", size: Buffer.byteLength(evidence) };
  const evidenceUrl = attachmentId => `${origin}/api/evidence/${id}/${attachmentId}`;
  async function attach(role, attachmentId, status) {
    setActor(actors[role]);
    const response = await upload(new Request(evidenceUrl(attachmentId), {
      method: "POST",
      headers: { origin, "content-type": "application/octet-stream", "x-filename": attachment.name },
      body: evidence,
    }), { params: Promise.resolve({ journal: id, id: attachmentId }) });
    const body = await response.json();
    assert.equal(response.status, status, `Upload as ${role}: ${JSON.stringify(body)}`);
    return body;
  }
  function readEvidence(attachmentId) {
    setActor(actors.reviewer);
    return download(new Request(evidenceUrl(attachmentId)), {
      params: Promise.resolve({ journal: id, id: attachmentId }),
    });
  }
  assert.deepEqual(await attach("preparer", attachment.id, 201), attachment);
  const reviewerDraft = randomUUID();
  await request("draft", "reviewer", {
    id: reviewerDraft, date: nextDate, memo: "Reviewer's draft", lines,
  }, 201);
  assert.equal((await request("reject", "preparer", { id: reviewerDraft }, 403)).message, "A reviewer must reject the journal.");
  assert.equal((await request("reject", "reviewer", { id: reviewerDraft }, 403)).message, "Ask another reviewer to reject your journal.");
  const drafts = await request("journals", "controller");
  assert.equal(drafts.find(entry => entry.id === reviewerDraft).rejected_at, null);
  assert.equal(drafts.find(entry => entry.id === id).rejected_at, null);
  assert.equal((await request("lock", "controller", { date }, 409)).message,
    "Resolve the outstanding journals before closing this period.");
  await request("reject", "preparer", { id }, 403);
  const pending = randomUUID();
  evidenceStorage.afterNextSave(async () => {
    await request("reject", "reviewer", { id });
    assert.equal((await request("post", "reviewer", { id }, 409)).message, "This journal has been rejected.");
    assert.deepEqual(await request("lock", "controller", { date }), { lockedThrough: date });
  });
  assert.equal((await attach("preparer", pending, 409)).message, "This journal has been rejected.");
  const journals = await request("journals", "controller");
  const rejected = journals.find(entry => entry.id === id);
  assert.ok(rejected);
  assert.match(rejected.rejected_at, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(rejected.posted_at, null);
  for (const role of ["preparer", "controller"]) {
    assert.equal((await attach(role, randomUUID(), 409)).message, "This journal has been rejected.");
  }
  const saves = evidenceStorage.saves;
  assert.equal((await attach("preparer", pending, 409)).message, "This journal has been rejected.");
  assert.deepEqual(await attach("preparer", attachment.id, 201), attachment);
  assert.equal(evidenceStorage.saves, saves);
  assert.deepEqual(await request(`attachments?journal=${id}`, "reviewer"), [attachment]);
  assert.equal((await readEvidence(pending)).status, 404);
  const file = await readEvidence(attachment.id);
  assert.equal(file.status, 200);
  assert.equal(await file.text(), evidence);
  const { rows } = await pool.query("select actor from audit_events where workspace_id=$1 and action='journal.rejected' and target=$2",
    [workspace, id]);
  assert.deepEqual(rows, [{ actor: actors.reviewer.uid }]);

  for (const legacy of [legacyInvoice, legacyPayment]) await request("reject", "reviewer", { id: legacy.id });
  assert.equal((await request("open-item", "preparer", legacyInvoice, 409)).message, "This journal has been rejected.");
  assert.deepEqual((await pool.query("select id from open_items where workspace_id=$1 and id=$2",
    [workspace, legacyInvoice.id])).rows, []);

  await request("post", "controller", { id: reviewerDraft });
  // Create and post one linked journal at a time so it is the sole close blocker.
  async function verifyLinkedDraft(journalId, action = "post", reviewId = journalId) {
    assert.equal((await request("reject", "reviewer", { id: journalId }, 409)).message,
      "Only standalone drafts can be rejected.");
    const entries = await request("journals", "reviewer");
    const entry = entries.find(journal => journal.id === journalId);
    assert.equal(entry.rejected_at, null);
    assert.equal(entry.posted_at, null);
    assert.equal((await request("lock", "controller", { date: nextDate }, 409)).message,
      "Resolve the outstanding journals before closing this period.");
    assert.deepEqual(await request(action, "reviewer", { id: reviewId }), { id: reviewId });
  }

  const batch = randomUUID();
  await request("batch-import", "preparer", {
    id: batch, source: "Test import",
    csv: ["reference,date,memo,account,amount",
      ...lines.map(({ account, amount }) => `batch-1,${nextDate},Imported journal,${account},${amount}`),
    ].join("\n"),
  }, 201);
  const [batchJournal] = await request(`batch-detail?id=${batch}`, "reviewer");
  await verifyLinkedDraft(batchJournal.id, "batch-post", batch);

  await request("open-item", "preparer", invoice, 201);
  await verifyLinkedDraft(item);

  assert.equal((await request("settlement", "preparer", legacyPayment, 409)).message, "This journal has been rejected.");
  assert.deepEqual((await pool.query("select id from item_settlements where workspace_id=$1 and id=$2",
    [workspace, legacyPayment.id])).rows, []);

  const settlement = randomUUID();
  await request("settlement", "preparer", {
    id: settlement, item, kind: "payment", account: "1000", date: nextDate, amount: "10.00",
  }, 201);
  await verifyLinkedDraft(settlement);

  const reversal = randomUUID();
  await request("reverse", "preparer", { id: reversal, source: reviewerDraft, date: nextDate }, 201);
  await verifyLinkedDraft(reversal);
  assert.deepEqual(await request("lock", "controller", { date: nextDate }), { lockedThrough: nextDate });
});
