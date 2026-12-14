import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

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
    export class Storage {
      bucket(name) {
        return { file(path) {
          const key = name + "/" + path;
          return {
            async save(bytes) { files.set(key, Buffer.from(bytes)); },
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
  process.env.DATABASE_URL = connectionString;
  process.env.NEANDER_STORAGE_BUCKET = "test-evidence";
  const pool = db();
  t.after(() => pool.end());
  await migrate(drizzle(pool), { migrationsFolder: "drizzle" });

  const workspace = randomUUID();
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
  });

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
  const date = "2026-09-30";
  const nextDate = "2026-10-01";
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
  await request("reject", "reviewer", { id });
  const journals = await request("journals", "controller");
  const rejected = journals.find(entry => entry.id === id);
  assert.ok(rejected);
  assert.match(rejected.rejected_at, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(rejected.posted_at, null);
  assert.equal((await request("post", "reviewer", { id }, 409)).message, "This journal has been rejected.");
  assert.deepEqual(await request("lock", "controller", { date }), { lockedThrough: date });
  for (const role of ["preparer", "controller"]) {
    assert.equal((await attach(role, randomUUID(), 409)).message, "This journal has been rejected.");
  }
  assert.deepEqual(await request(`attachments?journal=${id}`, "reviewer"), [attachment]);
  setActor(actors.reviewer);
  const file = await download(new Request(evidenceUrl(attachment.id)), {
    params: Promise.resolve({ journal: id, id: attachment.id }),
  });
  assert.equal(file.status, 200);
  assert.equal(await file.text(), evidence);
  const { rows } = await pool.query("select actor from audit_events where workspace_id=$1 and action='journal.rejected' and target=$2",
    [workspace, id]);
  assert.deepEqual(rows, [{ actor: actors.reviewer.uid }]);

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

  const item = randomUUID();
  await request("open-item", "preparer", {
    id: item, kind: "receivable", counterparty: "Test customer", reference: "INV-1",
    account: "4000", date: nextDate, due: nextDate, amount: "10.00",
  }, 201);
  await verifyLinkedDraft(item);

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
