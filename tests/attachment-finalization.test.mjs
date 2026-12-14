import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import { extname } from "node:path";
import { test } from "node:test";

const workspace_id = randomUUID();
const journal = { created_by: "preparer", posted_at: null, book_date: "2026-01-01" };
const events = [];
let member = { uid: "preparer", role: "preparer", workspace_id };
let reservation;
let object;
const saving = Promise.withResolvers();
const release = Promise.withResolvers();

export const signedIn = async () => member;
export const addMember = undefined, requestEmailLink = undefined, setMemberAccess = undefined,
  setup = undefined, signIn = undefined, signInWithLink = undefined, signOut = undefined;

export class Storage {
  bucket() {
    return { file: () => ({
      async save(bytes) {
        assert.ok(reservation);
        saving.resolve();
        await release.promise;
        object = bytes;
      },
      async delete() { object = undefined; },
      async download() { return [object]; },
    }) };
  }
}

const result = (...rows) => ({ rows, rowCount: rows.length });

export class Pool {
  async connect() {
    let locked = false;
    return {
      query: async (sql, values) => {
        if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) return result();
        if (sql.includes("from workspaces") && sql.endsWith("for update")) {
          locked = true;
          return result({ locked_through: null });
        }
        assert.ok(locked, "Workspace writes must hold the workspace lock");
        return this.query(sql, values);
      },
      release() {},
    };
  }

  async query(sql, values) {
    if (/^select (created_by,posted_at|book_date::text, created_by)/.test(sql)) return result(journal);
    if (sql.startsWith("select 1 from journal_batch_items")) return result();
    if (sql.includes("from journal_lines")) return result({ lines: 2, net: "0" });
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
      reservation = { id, name, size, sha256, actor, stored_at: null };
      return result(reservation);
    }
    if (sql.startsWith("update journal_attachments")) {
      if (!reservation || reservation.stored_at || (sql.includes("j.posted_at is null") && journal.posted_at)) return result();
      reservation.stored_at = new Date();
      return result(reservation);
    }
    if (sql.startsWith("delete from journal_attachments") && !reservation?.stored_at) {
      reservation = undefined;
      return result();
    }
    if (sql.includes("from journal_attachments")) {
      return reservation && (!sql.includes("stored_at is not null") || reservation.stored_at)
        ? result(reservation) : result();
    }
    assert.fail(`Unexpected fixture query: ${sql}`);
  }
}

test("posting a journal closes attachment finalization", async () => {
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
  try {
    const evidence = await import("../app/api/evidence/[journal]/[id]/route.ts");
    const ledger = await import("../app/api/ledger/[action]/route.ts");
    const origin = "http://127.0.0.1:8000";
    process.env.LEDGERWELL_ORIGIN = origin;
    process.env.DATABASE_URL = "fixture";
    process.env.NEANDER_STORAGE_BUCKET = "fixture";
    const journalId = randomUUID();
    const attachmentId = randomUUID();
    const attachment = { params: Promise.resolve({ journal: journalId, id: attachmentId }) };
    const upload = evidence.POST(new Request(origin, {
      method: "POST", headers: { origin, "x-filename": "receipt.txt" }, body: "fixture receipt",
    }), attachment);
    try {
      assert.equal(await Promise.race([saving.promise, upload]), undefined);
      member = { uid: "reviewer", role: "reviewer", workspace_id };
      const posted = await ledger.POST(new Request(origin, {
        method: "POST", headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({ id: journalId }),
      }), { params: Promise.resolve({ action: "post" }) });
      assert.equal(posted.status, 200);
    } finally {
      release.resolve();
    }
    assert.equal((await upload).status, 409);
    const listed = await ledger.GET(new Request(`${origin}/?journal=${journalId}`), {
      params: Promise.resolve({ action: "attachments" }),
    });
    assert.deepEqual(await listed.json(), []);
    assert.equal((await evidence.GET(new Request(origin), attachment)).status, 404);
    assert.deepEqual(events, [["reviewer", "journal.posted", journalId]]);
    assert.equal(reservation, undefined);
    assert.equal(object, undefined);
  } finally {
    hooks.deregister();
  }
});
