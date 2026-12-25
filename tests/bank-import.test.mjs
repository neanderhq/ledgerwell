import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import { extname } from "node:path";
import { test } from "node:test";

let fixture;
const result = (...rows) => ({ rows, rowCount: rows.length });
export class Pool {
  async connect() {
    fixture.transactions++;
    return { query: this.query.bind(this), release() {} };
  }
  async query(sql, values) {
    if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) return result();
    if (sql.includes("from workspaces")) return result({ locked_through: fixture.lock });
    if (sql.includes("from accounts")) return result({ name: "Fictional import cash" });
    if (sql.includes("from bank_statements")) return result(...fixture.statements);
    if (sql.includes("from statement_lines")) return result(...fixture.conflicts.filter(reference => values[2].includes(reference)).map(reference => ({ reference })));
    if (sql.includes("insert into bank_statements")) {
      fixture.statements.push({ id: values[1], source_hash: values[7], voided_at: null, exclusions: values[9] });
      return result();
    }
    if (sql.includes("insert into statement_lines")) {
      fixture.lines.push(...JSON.parse(values[3]));
      return result();
    }
    if (sql.includes("insert into audit_events")) { fixture.audits++; return result(); }
    assert.fail(`Unexpected bank fixture query: ${sql}`);
  }
}

test("bank row previews remain read-only and confirmation revalidates", async context => {
  const hooks = registerHooks({ resolve(specifier, parent, next) {
    if (specifier === "pg") return next(import.meta.url, parent);
    return next(specifier.startsWith(".") && !extname(specifier) ? `${specifier}.ts` : specifier, parent);
  } });
  const previous = process.env.DATABASE_URL;
  process.env.DATABASE_URL = "isolated-bank-fixture";
  context.after(() => {
    hooks.deregister();
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
  });
  const { previewStatement, importStatement } = await import("../server/banking.ts");
  const member = { workspace_id: randomUUID(), uid: "preparer", role: "preparer" };
  const base = { id: randomUUID(), account: "1000", start: "2027-01-01", end: "2027-01-31", csvFormat: "signed",
    csv: "Ref,Posted Date,Memo,Transaction Amount\ndeposit,2027/01/15,Fictional deposit,+25\nfee,16/01/2027,Fictional fee,-10" };
  const reset = () => { fixture = { transactions: 0, statements: [], lines: [], audits: 0, conflicts: [], lock: null }; };
  const noWrites = () => assert.deepEqual([fixture.transactions, fixture.statements.length, fixture.lines.length, fixture.audits], [0, 0, 0, 0]);
  for (const balances of [{}, { opening: "100" }, { closing: "115" }, { opening: " ", closing: "" }]) {
    await context.test(`missing balances ${JSON.stringify(balances)}`, async () => {
      reset();
      const preview = await previewStatement(member, { ...base, ...balances });
      assert.deepEqual(preview.lines.map(row => row.cents), ["2500", "-1000"]);
      assert.equal(preview.movement, "1500");
      assert.equal(preview.opening, balances.opening?.trim() ? "10000" : null);
      assert.equal(preview.closing, balances.closing ? "11500" : null);
      assert.equal(preview.difference, null);
      assert.equal(preview.hash, null);
      assert.equal(preview.balancesVerified, false);
      await assert.rejects(importStatement(member, { ...base, ...balances, previewHash: preview.hash }), /both opening and closing/);
      await assert.rejects(previewStatement(member, { ...base, ...balances, csv: base.csv.replace("2027/01/15", "1/2/2027") }), /ambiguous/);
      noWrites();
    });
  }
  await context.test("mismatch, current payload, period and retry", async () => {
    reset();
    const input = { ...base, opening: "100", closing: "115" };
    const preview = await previewStatement(member, input);
    const mismatch = await previewStatement(member, { ...input, closing: "110" });
    assert.equal(mismatch.difference, "500");
    await assert.rejects(importStatement(member, { ...input, closing: "110", previewHash: mismatch.hash }), /do not tie/);
    await assert.rejects(importStatement(member, { ...input, opening: "101", closing: "116", previewHash: preview.hash }), /Preview the current/);
    await assert.rejects(importStatement(member, { ...input, csv: input.csv.replace("Fictional fee", "Changed fee"), previewHash: preview.hash }), /Preview the current/);
    noWrites();
    fixture.lock = "2027-01-31";
    await assert.rejects(importStatement(member, { ...input, previewHash: preview.hash }), /locked period/);
    assert.equal(fixture.statements.length, 0);
    fixture.lock = null;
    const receipt = await importStatement(member, { ...input, previewHash: preview.hash });
    assert.deepEqual(receipt, { id: base.id, accountName: "Fictional import cash", startsOn: base.start, endsOn: base.end, lineCount: 2 });
    assert.deepEqual(await importStatement(member, { ...input, id: randomUUID(), previewHash: preview.hash }), receipt);
    assert.deepEqual([fixture.statements.length, fixture.lines.length, fixture.audits], [1, 2, 1]);
  });
  await context.test("reasoned exclusions survive balance verification", async () => {
    reset();
    const input = { ...base, csv: base.csv + "\nduplicate,2027-01-16,Duplicate fee,-10", exclusions: [{ row: 4, reason: "Confirmed duplicate" }] };
    fixture.conflicts = ["duplicate"];
    const rowsOnly = await previewStatement(member, input);
    assert.equal(rowsOnly.movement, "1500");
    assert.equal(rowsOnly.lines[2].reason, "Confirmed duplicate");
    assert.equal(rowsOnly.lines[2].referenceConflict, false);
    assert.equal(rowsOnly.problem, null);
    noWrites();
    fixture.conflicts = [];
    const balanced = { ...input, opening: "100", closing: "115" };
    const preview = await previewStatement(member, balanced);
    await assert.rejects(importStatement(member, { ...balanced, exclusions: [{ row: 4, reason: " " }], previewHash: preview.hash }), /reason/);
    await assert.rejects(importStatement(member, { ...balanced, exclusions: [{ row: 4, reason: "Changed reason" }], previewHash: preview.hash }), /Preview the current/);
    await importStatement(member, { ...balanced, previewHash: preview.hash });
    assert.equal(fixture.lines.length, 2);
    assert.deepEqual(fixture.statements[0].exclusions.rows[0].cells, ["duplicate", "2027-01-16", "Duplicate fee", "-10"]);
    assert.equal(fixture.audits, 1);
  });
  await context.test("reversed amounts, split columns, alias collision and strict compatibility", async () => {
    reset();
    const reversed = await previewStatement(member, { ...base, csvFormat: "signed-reversed" });
    assert.equal(reversed.movement, "-1500");
    const split = { ...base, csvFormat: "debit-positive", csv: "Transaction ID,Transaction Date,Details,Debit Amount,Credit Amount\ndeposit,2027-01-15,Deposit,25,\nfee,2027-01-16,Fee,,10" };
    assert.equal((await previewStatement(member, split)).movement, "1500");
    assert.equal((await previewStatement(member, { ...split, csvFormat: "debit-negative" })).movement, "-1500");
    await assert.rejects(previewStatement(member, { ...base, csv: base.csv.replace("Ref,", "Reference,Ref,") }), /exactly one column for reference/);
    noWrites();
    const { csvFormat, ...strict } = base;
    assert.equal(csvFormat, "signed");
    await importStatement(member, { ...strict, opening: "100", closing: "115", csv: "reference,date,description,amount\ndeposit,2027-01-15,Deposit,25\nfee,2027-01-16,Fee,-10" });
    assert.equal(fixture.audits, 1);
  });
});
