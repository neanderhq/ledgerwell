import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import { extname } from "node:path";
import { test } from "node:test";

const workspace_id = randomUUID();
const preparer = { uid: "preparer", role: "preparer", workspace_id };
const reviewer = { uid: "reviewer", role: "reviewer", workspace_id };
let fixture;

export const signedIn = async () => fixture.member;
export const addMember = undefined, requestEmailLink = undefined, setMemberAccess = undefined,
  setup = undefined, signIn = undefined, signInWithLink = undefined, signOut = undefined;

export class Storage {
  bucket() {
    return { file: () => ({
      async save(bytes, { metadata }) {
        fixture.writes++;
        if (fixture.writes > 1) fixture.writingAgain.resolve("second write");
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
    let workspaceLocked = false;
    let attachmentLock;
    return {
      query: async (sql, values) => {
        if (sql === "BEGIN") return result();
        if (sql === "COMMIT" || sql === "ROLLBACK") {
          if (attachmentLock) {
            fixture.attachmentLock = undefined;
            attachmentLock.resolve();
          }
          return result();
        }
        if (sql.includes("from workspaces") && sql.endsWith("for update")) {
          workspaceLocked = true;
          return result({ locked_through: null });
        }
        if (sql.includes("from journal_attachments") && sql.endsWith("for update of a")) {
          while (fixture.attachmentLock) {
            fixture.retryWaiting.resolve();
            await fixture.attachmentLock.promise;
          }
          attachmentLock = fixture.attachmentLock = Promise.withResolvers();
          return this.query(sql, values);
        }
        assert.ok(workspaceLocked, "Workspace writes must hold the workspace lock");
        return this.query(sql, values);
      },
      release() {},
    };
  }

  async query(sql, values) {
    const { journal, batch, events, reservation } = fixture;
    if (/^select (created_by,posted_at|book_date::text, created_by)/.test(sql)) return result(journal);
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
    if (sql.startsWith("update journal_attachments")) {
      if (!reservation || reservation.stored_at || (sql.includes("j.posted_at is null") && journal.posted_at) ||
          (sql.includes("j.rejected_at is null") && journal.rejected_at)) return result();
      reservation.stored_at = new Date();
      return result(reservation);
    }
    if (sql.startsWith("delete from journal_attachments") && !reservation?.stored_at) {
      fixture.reservation = undefined;
      return result();
    }
    if (sql.endsWith("for update of a")) {
      return reservation ? result({ stored_at: reservation.stored_at, rejected_at: journal.rejected_at }) : result();
    }
    if (sql.includes("from journal_attachments")) {
      return reservation && (!sql.includes("stored_at is not null") || reservation.stored_at)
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
    { name: "an overlapping retry skips storage after cleanup", action: "post", event: "journal.posted", retry: true },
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
        batch, events: [], writes: 0, failDelete, saving: Promise.withResolvers(), release: Promise.withResolvers(),
        deleting: Promise.withResolvers(), releaseDelete: Promise.withResolvers(),
        retryWaiting: Promise.withResolvers(), writingAgain: Promise.withResolvers(),
      };
      const attachment = { params: Promise.resolve({ journal: journalId, id: randomUUID() }) };
      const upload = (context = attachment) => evidence.POST(new Request(origin, {
        method: "POST", headers: { origin, "x-filename": "receipt.txt" }, body: "fixture receipt",
      }), context);
      const first = upload();
      let second;
      try {
        assert.equal(await Promise.race([fixture.saving.promise, first]), undefined);
        if (retry) {
          second = upload();
          assert.equal(await Promise.race([fixture.retryWaiting.promise, fixture.writingAgain.promise, second]), undefined);
          assert.equal(fixture.writes, 1);
          assert.ok(fixture.reservation);
        }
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
      } finally {
        fixture.release.resolve();
        fixture.releaseDelete.resolve();
        await Promise.all([first, second]);
      }
      assert.equal((await first).status, failDelete ? 503 : 409);
      if (second) assert.equal((await second).status, 409);
      if (action === "reject") {
        fixture.member = preparer;
        if (failDelete) {
          assert.ok(fixture.reservation);
          assert.ok(fixture.object);
          const cleanup = await upload();
          assert.equal(cleanup.status, 409);
          assert.match((await cleanup.json()).message, /has been rejected/);
        }
        const newAttachment = await upload({ params: Promise.resolve({ journal: journalId, id: randomUUID() }) });
        assert.equal(newAttachment.status, 409);
        assert.match((await newAttachment.json()).message, /has been rejected/);
        fixture.member = reviewer;
      }
      assert.equal(fixture.writes, failDelete && action === "post" ? 2 : 1);
      const listed = await ledger.GET(new Request(`${origin}/?journal=${journalId}`), {
        params: Promise.resolve({ action: "attachments" }),
      });
      assert.equal(listed.status, 200);
      assert.deepEqual(await listed.json(), []);
      assert.equal((await evidence.GET(new Request(origin), attachment)).status, 404);
      assert.deepEqual(fixture.events, [[reviewer.uid, event, batch?.id ?? journalId]]);
      assert.equal(fixture.reservation, undefined);
      assert.equal(fixture.object, undefined);
    });
  }
});
