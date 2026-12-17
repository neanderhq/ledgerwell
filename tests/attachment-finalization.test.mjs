import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import { extname } from "node:path";
import { test } from "node:test";

const workspace_id = randomUUID();
const preparer = { uid: "preparer", role: "preparer", workspace_id };
const controller = { uid: "controller", role: "controller", workspace_id };
const reviewer = { uid: "reviewer", role: "reviewer", workspace_id };
let fixture;

export const signedIn = async () => fixture.member;
export const cancelInvitation = undefined, inviteMember = undefined, requestEmailLink = undefined,
  setMemberAccess = undefined, setup = undefined, signInWithLink = undefined, signOut = undefined;

export class Storage {
  bucket() {
    return { file: () => ({
      async save(bytes, { metadata }) {
        fixture.writes++;
        assert.equal(fixture.clients, 0, "Storage upload must not hold a database client");
        assert.ok(fixture.reservation);
        fixture.saving.resolve();
        await fixture.release.promise;
        if (fixture.object) throw new Error("Object already exists");
        fixture.object = bytes;
        fixture.metadata = { metadata: metadata.metadata, size: bytes.length };
      },
      async getMetadata() {
        if (!fixture.object) throw new Error("Object missing");
        return [fixture.metadata];
      },
      async delete() {
        assert.equal(fixture.clients, 0, "Storage cleanup must not hold a database client");
        fixture.deleting.resolve("deleting");
        await fixture.releaseDelete.promise;
        if (fixture.failDelete) {
          fixture.failDelete = false;
          throw new Error("Storage deletion unavailable");
        }
        fixture.object = undefined;
      },
      async download() { return [fixture.object]; },
    }) };
  }
}

const result = (...rows) => ({ rows, rowCount: rows.length });

export class Pool {
  async connect() {
    fixture.clients++;
    let workspaceLocked = false;
    return {
      query: async (sql, values) => {
        if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) return result();
        if (sql.includes("from workspaces") && sql.endsWith("for update")) {
          workspaceLocked = true;
          return result({ locked_through: null });
        }
        assert.ok(workspaceLocked, "Workspace transactions must hold the workspace lock");
        return this.query(sql, values);
      },
      release() { fixture.clients--; },
    };
  }

  async query(sql, values) {
    const { journal, batch, events, reservation } = fixture;
    if (/^select (created_by,posted_at|book_date::text, created_by)/.test(sql)) return result(journal);
    if (sql.startsWith("select posted_at,rejected_at")) return result(journal);
    if (sql.startsWith("insert into accounts")) return result({ code: values[1] });
    if (sql.startsWith("select j.book_date::text")) return result({ ...journal, standalone: !batch });
    if (sql.startsWith("select 1 from journal_batch_items")) return batch ? result({}) : result();
    if (sql.includes("from journal_batches")) return values[1] === batch?.id ? result(batch) : result();
    if (sql.includes("from journal_batch_items i")) {
      assert.equal(values[1], batch?.id);
      assert.equal(batch.journal_id, journal.id);
      if (sql.startsWith("select")) return result({ ...journal, line_count: 2, net: "0" });
      assert.ok(sql.startsWith("update journals j set"));
      journal.posted_by = values[2];
      journal.posted_at = new Date();
      return result(journal);
    }
    if (sql.includes("from journal_lines")) return result({ lines: 2, net: "0" });
    if (sql.startsWith("update journal_batches set")) {
      assert.equal(values[1], batch?.id);
      batch.posted_by = values[2];
      return result(batch);
    }
    if (sql.startsWith("update journals set rejected_at")) {
      journal.rejected_at = new Date();
      return result(journal);
    }
    if (sql.startsWith("update journals set")) {
      journal.posted_by = values[2];
      journal.posted_at = new Date();
      return result(journal);
    }
    if (sql.startsWith("insert into audit_events")) {
      events.push(values.slice(1));
      return result();
    }
    if (sql.includes("as journal_files")) return result({ journal_files: 0, workspace_files: 0, bytes: "0" });
    if (sql.startsWith("insert into journal_attachments")) {
      const [, , id, name, size, sha256, actor] = values;
      fixture.reservation = { id, name, size, sha256, actor, stored_at: null };
      return result(fixture.reservation);
    }
    if (sql.startsWith("update journal_attachments set claim_token=$4")) {
      if (!reservation || reservation.stored_at || reservation.claim_token) return result();
      reservation.claim_token = values[3];
      return result(reservation);
    }
    if (sql.startsWith("update journal_attachments set claim_token=null")) {
      if (reservation?.claim_token === values[3]) reservation.claim_token = null;
      return result();
    }
    if (sql.startsWith("update journal_attachments set stored_at")) {
      assert.equal(reservation.claim_token, values[3]);
      assert.ok(!journal.posted_at && !journal.rejected_at);
      reservation.stored_at = new Date();
      reservation.claim_token = null;
      return result(reservation);
    }
    if (sql.startsWith("delete from journal_attachments")) {
      if (reservation?.claim_token === values[3] && !reservation.stored_at) fixture.reservation = undefined;
      return result();
    }
    if (sql.endsWith("for update of a")) {
      return reservation?.id === values[2] ? result({ ...journal, ...reservation }) : result();
    }
    if (sql.includes("from journal_attachments")) {
      const requested = values.length === 2 || reservation?.id === values[2];
      return requested && reservation && (!sql.includes("stored_at is not null") || reservation.stored_at)
        ? result(reservation) : result();
    }
    assert.fail(`Unexpected fixture query: ${sql}`);
  }
}

test("posting or rejection closes attachment finalization", async t => {
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (["@/server/auth", "@google-cloud/storage", "pg"].includes(specifier)) {
        return nextResolve(import.meta.url, context);
      }
      if (specifier.startsWith("@/")) {
        return nextResolve(new URL(`../${specifier.slice(2)}.ts`, import.meta.url).href, context);
      }
      return nextResolve(specifier.startsWith(".") && !extname(specifier) ? `${specifier}.ts` : specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  const evidence = await import("../app/api/evidence/[journal]/[id]/route.ts");
  const ledger = await import("../app/api/ledger/[action]/route.ts");
  const origin = "http://127.0.0.1:8000";
  process.env.LEDGERWELL_ORIGIN = origin;
  process.env.DATABASE_URL = "fixture";
  process.env.NEANDER_STORAGE_BUCKET = "fixture";

  const cases = [
    { name: "ordinary posting", action: "post", event: "journal.posted" },
    { name: "batch posting", action: "batch-post", event: "journal_batch.posted" },
    { name: "an overlapping retry respects the active claim", action: "post", event: "journal.posted", retry: true },
    { name: "a retry can finish failed cleanup", action: "post", event: "journal.posted", retry: true, failDelete: true },
    { name: "rejection during upload", action: "reject", event: "journal.rejected", retry: true },
    { name: "retry after rejection can finish failed cleanup", action: "reject", event: "journal.rejected", failDelete: true },
  ];
  for (const { name, action, event, retry, failDelete } of cases) {
    await t.test(name, { timeout: 5000 }, async () => {
      const journalId = randomUUID();
      const batch = action === "batch-post" ? { id: randomUUID(), journal_id: journalId, created_by: preparer.uid } : undefined;
      fixture = {
        member: preparer, journal: { id: journalId, created_by: preparer.uid, posted_at: null, book_date: "2026-01-01" },
        batch, events: [], writes: 0, clients: 0, failDelete, saving: Promise.withResolvers(), release: Promise.withResolvers(),
        deleting: Promise.withResolvers(), releaseDelete: Promise.withResolvers(),
      };
      const attachment = { params: Promise.resolve({ journal: journalId, id: randomUUID() }) };
      const upload = (context = attachment) => evidence.POST(new Request(origin, {
        method: "POST", headers: { origin, "x-filename": "receipt.txt" }, body: "fixture receipt",
      }), context);
      const first = upload();
      try {
        assert.equal(await Promise.race([fixture.saving.promise, first]), undefined);
        if (retry) {
          const overlapping = await upload();
          assert.equal(overlapping.status, 409);
          assert.match((await overlapping.json()).message, /being processed/);
          assert.equal(fixture.writes, 1);
          assert.ok(fixture.reservation);
        }
        const addAccount = async code => {
          fixture.member = controller;
          const added = await ledger.POST(new Request(origin, {
            method: "POST", headers: { origin, "content-type": "application/json" },
            body: JSON.stringify({ code, name: "Fixture expense account", kind: "expense" }),
          }), { params: Promise.resolve({ action: "account" }) });
          assert.equal(added.status, 201);
          assert.deepEqual(await added.json(), { code });
        };
        await addAccount("6120");
        fixture.member = reviewer;
        const targetId = batch?.id ?? journalId;
        const reviewed = await ledger.POST(new Request(origin, {
          method: "POST", headers: { origin, "content-type": "application/json" },
          body: JSON.stringify({ id: targetId }),
        }), { params: Promise.resolve({ action }) });
        assert.equal(reviewed.status, 200);
        if (action === "reject") {
          assert.ok(fixture.journal.rejected_at);
          assert.equal(fixture.journal.posted_at, null);
        } else {
          assert.equal(fixture.journal.posted_by, reviewer.uid);
        }
        if (batch) assert.equal(batch.posted_by, reviewer.uid);
        fixture.release.resolve();
        assert.equal(await Promise.race([fixture.deleting.promise, first]), "deleting");
        assert.ok(fixture.reservation);
        assert.ok(fixture.object);
        assert.equal(fixture.writes, 1);
        await addAccount("6121");
      } finally {
        fixture.release.resolve();
        fixture.releaseDelete.resolve();
        await first;
      }
      assert.equal((await first).status, failDelete ? 503 : 409);
      fixture.member = preparer;
      if (failDelete) {
        assert.ok(fixture.reservation);
        assert.ok(fixture.object);
        const cleanup = await upload();
        assert.equal(cleanup.status, 409);
        assert.match((await cleanup.json()).message, action === "reject" ? /has been rejected/ : /already been posted/);
      }
      if (action === "reject") {
        const newAttachment = await upload({ params: Promise.resolve({ journal: journalId, id: randomUUID() }) });
        assert.equal(newAttachment.status, 409);
        assert.match((await newAttachment.json()).message, /has been rejected/);
      }
      fixture.member = reviewer;
      assert.equal(fixture.writes, 1);
      const listed = await ledger.GET(new Request(`${origin}/?journal=${journalId}`), {
        params: Promise.resolve({ action: "attachments" }),
      });
      assert.equal(listed.status, 200);
      assert.deepEqual(await listed.json(), []);
      assert.equal((await evidence.GET(new Request(origin), attachment)).status, 404);
      assert.deepEqual(fixture.events, [
        [controller.uid, "account.added", "6120"],
        [reviewer.uid, event, batch?.id ?? journalId],
        [controller.uid, "account.added", "6121"],
      ]);
      assert.equal(fixture.reservation, undefined);
      assert.equal(fixture.object, undefined);
    });
  }

  await t.test("an expired claimant cannot publish, and a retry can adopt the verified object", { timeout: 5000 }, async () => {
    const journalId = randomUUID();
    const attachment = { params: Promise.resolve({ journal: journalId, id: randomUUID() }) };
    fixture = {
      member: preparer, journal: { id: journalId, created_by: preparer.uid, posted_at: null, book_date: "2026-01-01" },
      events: [], writes: 0, clients: 0,
      saving: Promise.withResolvers(), release: Promise.withResolvers(),
    };
    const upload = () => evidence.POST(new Request(origin, {
      method: "POST", headers: { origin, "x-filename": "receipt.txt" }, body: "fixture receipt",
    }), attachment);
    const first = upload();
    const replacement = randomUUID();
    try {
      assert.equal(await Promise.race([fixture.saving.promise, first]), undefined);
      fixture.reservation.claim_token = replacement;
    } finally {
      fixture.release.resolve();
    }
    assert.equal((await first).status, 409);
    assert.equal(fixture.reservation.claim_token, replacement);
    assert.equal(fixture.reservation.stored_at, null);
    assert.deepEqual(fixture.events, []);
    // Model expiry of the replacement claim before the next request.
    fixture.reservation.claim_token = null;
    assert.equal((await upload()).status, 201);
    assert.equal((await upload()).status, 201);
    assert.equal(fixture.writes, 2);
    assert.deepEqual(fixture.events, [[preparer.uid, "journal.attachment_added", fixture.reservation.id]]);
    fixture.member = reviewer;
    const posted = await ledger.POST(new Request(origin, {
      method: "POST", headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ id: journalId }),
    }), { params: Promise.resolve({ action: "post" }) });
    assert.equal(posted.status, 200);
    const downloaded = await evidence.GET(new Request(origin), attachment);
    assert.equal(downloaded.status, 200);
    assert.equal(await downloaded.text(), "fixture receipt");
  });
});
