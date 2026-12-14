import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import { test } from "node:test";
import pg from "pg";

// Resolve the server's extensionless imports when loading TypeScript directly in Node.
const serverURL = new URL("../server/", import.meta.url).href;
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (/^\.\/[a-z-]+$/.test(specifier) && context.parentURL?.startsWith(serverURL)) {
      return nextResolve(specifier + ".ts", context);
    }
    return nextResolve(specifier, context);
  },
});
const { reconcile, statementDetails, updateMatch } = await import("../server/banking.ts");
hooks.deregister();

test("reconciliation requires the revision the reviewer loaded", async ({ mock }) => {
  const id = randomUUID();
  const workspace_id = randomUUID();
  const preparer = { workspace_id, uid: "preparer", role: "preparer" };
  const reviewer = { workspace_id, uid: "reviewer", role: "reviewer" };
  const statement = {
    account_code: "1000", starts_on: "2026-01-01", ends_on: "2026-01-31",
    opening_cents: "0", closing_cents: "100", imported_by: preparer.uid,
    reconciled_by: null, reconciled_at: null, match_revision: 0,
  };
  const line = { reference: "deposit", journal_id: randomUUID(), journal_line_no: 1 };
  const newJournal = randomUUID();

  const query = async (sql, params) => {
    if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql) || sql.startsWith("insert into audit_events")) return {};
    if (sql.startsWith("select locked_through::text")) return { rows: [{ locked_through: null }] };
    if (sql.startsWith("select account_code")) {
      const { match_revision, ...row } = statement;
      return { rows: [sql.includes("match_revision") ? { ...row, match_revision } : row] };
    }
    if (sql.startsWith("select 1 from statement_lines")) return { rowCount: 1 };
    if (sql.startsWith("update statement_lines set journal_id=")) {
      line.journal_id = params[3];
      line.journal_line_no = params[4];
      return { rowCount: 1 };
    }
    if (sql.startsWith("update bank_statements set match_revision=match_revision+1")) {
      statement.match_revision++;
      return { rowCount: 1 };
    }
    if (sql.startsWith("select closing_cents::text")) return { rows: [] };
    if (sql.startsWith("select count(*)")) return { rows: [{ unmatched: 0, matched_cents: "100" }] };
    if (sql.startsWith("update bank_statements set reconciled_by=")) {
      statement.reconciled_by = params[2];
      statement.reconciled_at = new Date();
      return { rowCount: 1 };
    }
    assert.fail("Unexpected database query: " + sql);
  };
  mock.method(pg.Pool.prototype, "query", async sql => {
    assert.match(sql, /^select s\.match_revision as "matchRevision"/);
    return { rows: [{ matchRevision: statement.match_revision, lines: [{ ...line }] }] };
  });
  mock.method(pg.Pool.prototype, "connect", async () => ({ query, release() {} }));
  process.env.DATABASE_URL = "postgresql:///fixture";

  const original = await statementDetails(reviewer, id);
  assert.equal(statement.reconciled_at, null);
  await updateMatch(preparer, { id, reference: line.reference, journal: newJournal, line: 1 });
  await assert.rejects(reconcile(reviewer, id, original.matchRevision), { status: 409 });
  assert.equal(statement.reconciled_at, null);

  const reloaded = await statementDetails(reviewer, id);
  assert.equal(reloaded.matchRevision, original.matchRevision + 1);
  assert.equal(reloaded.lines[0].journal_id, newJournal);
  assert.deepEqual(await reconcile(reviewer, id, reloaded.matchRevision), { id });
  assert.equal(statement.reconciled_by, reviewer.uid);
  assert.ok(statement.reconciled_at);
});
