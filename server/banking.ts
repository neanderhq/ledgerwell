import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { csvRows } from "./csv";
import { db, transaction } from "./db";
import { bookDate, field, Problem, uuid } from "./http";
import { saveReconciliationReport } from "./reconciliation-report";
import { addPayoutSources, parsePayoutSources } from "./payouts";
import { audit, insertDraft, requireOpen, type Member } from "./ledger";
import { bankRulePreview } from "./bank-rules";

function cents(value: unknown) {
  const amount = field(value, "amount", 16);
  if (!/^-?\d{1,12}(\.\d{1,2})?$/.test(amount)) {
    throw new Problem(400, "Enter dollar amounts with up to two decimal places.");
  }
  const [integer, fraction = ""] = amount.replace(/^-/, "").split(".");
  const magnitude = BigInt(integer) * 100n + BigInt(fraction.padEnd(2, "0"));
  return amount.startsWith("-") ? -magnitude : magnitude;
}

function parseStatement(body: Record<string, unknown>) {
  const id = uuid(body.id);
  const account = field(body.account, "account", 20);
  const startsOn = bookDate(body.start);
  const endsOn = bookDate(body.end);
  if (startsOn > endsOn) throw new Problem(400, "The closing date must follow the opening date.");
  const opening = cents(body.opening);
  const closing = cents(body.closing);
  const csv = field(body.csv, "bank CSV", 240000);
  const [header, ...rows] = csvRows(csv);
  if (header?.join(",") !== "reference,date,description,amount" || rows.length === 0 || rows.length > 2500) {
    throw new Problem(400, "Use the required four columns and 1 to 2,500 transactions.");
  }
  const lines = rows.map((row, index) => {
    if (row.length !== 4) throw new Problem(400, `Check the columns on row ${index + 2}.`);
    const date = bookDate(row[1]);
    const amount = cents(row[3]);
    if (date < startsOn || date > endsOn || amount === 0n) {
      throw new Problem(400, `Check the date and amount on row ${index + 2}.`);
    }
    return { reference: field(row[0], "bank reference", 100), date, label: field(row[2], "description", 300), cents: String(amount) };
  });
  if (new Set(lines.map(line => line.reference)).size !== lines.length) throw new Problem(400, "Bank references must be unique within a statement.");
  if (opening + lines.reduce((total, line) => total + BigInt(line.cents), 0n) !== closing) {
    throw new Problem(409, "The transactions do not tie to the opening and closing balances.");
  }
  const payload = { account, startsOn, endsOn, opening: String(opening), closing: String(closing), lines };
  const hash = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
  return { ...payload, id, hash };
}

export async function importStatement(member: Member, body: Record<string, unknown>) {
  const data = parseStatement(body);
  return transaction(async client => {
    const lock = await requireOpen(client, member);
    const account = await client.query("select 1 from accounts where workspace_id=$1 and code=$2 and bank_account",
      [member.workspace_id, data.account]);
    if (!account.rowCount) throw new Problem(404, "Choose a bank or card account.");
    const prior = await client.query(
      `select id,source_hash from bank_statements where workspace_id=$1
       and (id=$2 or (account_code=$3 and starts_on <= $5 and ends_on >= $4))`,
      [member.workspace_id, data.id, data.account, data.startsOn, data.endsOn]);
    if (prior.rows.some(row => row.source_hash === data.hash)) return { id: prior.rows.find(row => row.source_hash === data.hash).id };
    if (prior.rowCount) throw new Problem(409, "This account already has a statement covering those dates.");
    if (lock && data.startsOn <= lock) throw new Problem(409, "This statement overlaps a locked period.");
    if ((await client.query(
      "select 1 from statement_lines where workspace_id=$1 and account_code=$2 and reference=any($3) limit 1",
      [member.workspace_id, data.account, data.lines.map(line => line.reference)])).rowCount) {
      throw new Problem(409, "A bank reference is already present on another statement.");
    }
    await client.query(
      `insert into bank_statements (workspace_id,id,account_code,starts_on,ends_on,opening_cents,closing_cents,source_hash,imported_by)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [member.workspace_id, data.id, data.account, data.startsOn, data.endsOn, data.opening, data.closing, data.hash, member.uid]);
    await client.query(
      `insert into statement_lines (workspace_id,statement_id,account_code,reference,bank_date,description,amount_cents)
       select $1,$2,$3,l.reference,l.date,l.label,l.cents
       from jsonb_to_recordset($4) as l(reference text,date date,label text,cents bigint)`,
      [member.workspace_id, data.id, data.account, JSON.stringify(data.lines)]);
    await audit(client, member, "statement.imported", data.id);
    return { id: data.id };
  });
}

export async function listStatements(member: Member) {
  const { rows } = await db().query(
    `select s.id,s.account_code,a.name,s.starts_on::text,s.ends_on::text,s.imported_by,s.reconciled_at,
       s.opening_cents::text,s.closing_cents::text,count(l.reference) filter(where l.journal_id is null)::int as unmatched
     from bank_statements s join accounts a on a.workspace_id=s.workspace_id and a.code=s.account_code
     left join statement_lines l on l.workspace_id=s.workspace_id and l.statement_id=s.id
     where s.workspace_id=$1 group by s.workspace_id,s.id,a.name order by s.ends_on desc,s.id`,
    [member.workspace_id]);
  return rows;
}

export async function statementDetails(member: Member, input: unknown) {
  const id = uuid(input);
  const { rows } = await db().query(
    `select s.match_revision as "matchRevision", coalesce((
       select json_agg(l order by l.bank_date,l.reference) from (
         select sl.reference,sl.bank_date::text,sl.description,sl.amount_cents::text,sl.journal_id,sl.journal_line_no,j.memo,
           category.id as categorization_id, category.posted_at is not null as categorization_posted,
           coalesce((select json_agg(json_build_object('id',source.journal_id,'line_no',source.line_no,
             'memo',entry.memo,'book_date',entry.book_date,'amount_cents',line.amount_cents::text,
             'account',line.account_code) order by line.amount_cents<0,entry.book_date,source.journal_id)
             from statement_payout_sources source
             join journal_lines line using(workspace_id,journal_id,line_no)
             join journals entry on entry.workspace_id=source.workspace_id and entry.id=source.journal_id
             where source.workspace_id=sl.workspace_id and source.account_code=sl.account_code and source.reference=sl.reference
           ), '[]'::json) as payout_sources
         from statement_lines sl left join journals j on j.workspace_id=sl.workspace_id and j.id=sl.journal_id
         left join journals category on category.workspace_id=sl.workspace_id and category.id=sl.categorization_journal_id
           and category.rejected_at is null
         where sl.workspace_id=s.workspace_id and sl.statement_id=s.id
       ) l
     ), '[]'::json) as lines
     from bank_statements s where s.workspace_id=$1 and s.id=$2`, [member.workspace_id, id]);
  if (!rows.length) throw new Problem(404, "Statement unavailable.");
  return rows[0];
}

export async function candidates(member: Member, input: unknown, ref: unknown, bill: string | null) {
  const id = uuid(input);
  const reference = field(ref, "bank reference", 100);
  return bankCandidates(member, id, reference, bill === null ? null : field(bill, "bill reference", 100));
}

async function bankCandidates(member: Member, id: string, reference: string, bill: string | null, client?: PoolClient) {
  const { rows } = await (client ?? db()).query(
    `select j.id,j.memo,j.book_date::text,l.line_no,coalesce(payment.bill_references,array[]::text[]) as bill_references
     from statement_lines sl
     join bank_statements s on s.workspace_id=sl.workspace_id and s.id=sl.statement_id and s.reconciled_at is null
     join journal_lines l on l.workspace_id=sl.workspace_id and l.account_code=sl.account_code and l.amount_cents=sl.amount_cents
     join journals j on j.workspace_id=l.workspace_id and j.id=l.journal_id and j.posted_at is not null and j.book_date<=s.ends_on
     left join journals category on category.workspace_id=sl.workspace_id and category.id=sl.categorization_journal_id
       and category.rejected_at is null
     left join lateral (
       select array_agg(distinct i.reference order by i.reference) as bill_references,
         bool_or(lower(i.reference)=lower($4)) as searched,
         bool_or(lower(i.reference)=lower(sl.reference)) as exact_reference
       from item_settlements p
       join open_items i on i.workspace_id=p.workspace_id and i.id=p.item_id and i.kind='payable'
       where p.workspace_id=j.workspace_id and p.id=j.id and p.kind='payment'
     ) payment on true
     where sl.workspace_id=$1 and sl.statement_id=$2 and sl.reference=$3 and sl.journal_id is null
       and ($4::text is null or payment.searched)
       and (category.id is null or category.id=j.id)
       and not exists (select 1 from statement_lines owner where owner.workspace_id=j.workspace_id
         and owner.categorization_journal_id=j.id and (owner.statement_id,owner.reference)<>(sl.statement_id,sl.reference))
       and not exists (select 1 from statement_lines matched where matched.workspace_id=l.workspace_id and matched.journal_id=l.journal_id and matched.journal_line_no=l.line_no)
       and not exists (select 1 from statement_payout_sources used where used.workspace_id=l.workspace_id
         and used.journal_id=l.journal_id and used.line_no=l.line_no)
     order by coalesce(payment.exact_reference,false) desc,abs(j.book_date-sl.bank_date),j.id,l.line_no limit 50`,
    [member.workspace_id, id, reference, bill]);
  return rows;
}

export async function categorizeBankLine(member: Member, input: Record<string, unknown>) {
  const id = uuid(input.id);
  const journal = uuid(input.journal);
  const reference = field(input.reference, "bank reference", 100);
  if (!Array.isArray(input.allocations) || input.allocations.length < 1 || input.allocations.length > 20) {
    throw new Problem(400, "Enter between 1 and 20 allocations.");
  }
  const allocations = input.allocations.map(value => {
    if (!value || typeof value !== "object") throw new Problem(400, "Enter an allocation account and amount.");
    const account = field(value.account, "allocation account", 20);
    const amount = cents(value.amount);
    if (amount <= 0n) throw new Problem(400, "Enter positive allocation amounts.");
    return { account, amount };
  });
  return transaction(async client => {
    const lock = await requireOpen(client, member);
    const { rows: [line] } = await client.query(
      `select sl.account_code,sl.bank_date::text,sl.description,sl.amount_cents::text,sl.journal_id,
         s.reconciled_at,category.id as categorization_id
       from statement_lines sl join bank_statements s on s.workspace_id=sl.workspace_id and s.id=sl.statement_id
       left join journals category on category.workspace_id=sl.workspace_id and category.id=sl.categorization_journal_id
         and category.rejected_at is null
       where sl.workspace_id=$1 and sl.statement_id=$2 and sl.reference=$3`, [member.workspace_id, id, reference]);
    if (!line) throw new Problem(404, "Bank transaction unavailable.");
    if (line.reconciled_at || (lock && line.bank_date <= lock)) throw new Problem(409, "This transaction is closed.");
    if (line.categorization_id !== journal && (line.journal_id || line.categorization_id)) {
      throw new Problem(409, "This transaction already has a match or categorization.");
    }
    const amount = BigInt(line.amount_cents);
    const sign = amount < 0n ? 1n : -1n;
    if (allocations.reduce((total, row) => total + row.amount, 0n) !== amount * -sign) {
      throw new Problem(400, "Allocations must add up to the transaction amount.");
    }
    const { rows } = await client.query<{ code: string }>(
      "select code from accounts where workspace_id=$1 and code=any($2::text[]) and not bank_account and code not in ('1100','2000')",
      [member.workspace_id, allocations.map(row => row.account)]);
    const codes = new Set(rows.map(row => row.code));
    if (allocations.some(row => !codes.has(row.account))) throw new Problem(400, "Choose non-bank, non-control accounts for the allocations.");
    if (!line.categorization_id && (await bankCandidates(member, id, reference, reference, client)).length) {
      throw new Problem(409, "A posted bill payment has this reference. Review it under Find match.");
    }
    if (!line.categorization_id && (await client.query("select 1 from journals where workspace_id=$1 and id=$2",
      [member.workspace_id, journal])).rowCount) throw new Problem(409, "That journal reference is already in use.");
    const entry = { id: journal, book_date: line.bank_date, memo: line.description.slice(0, 180), lines: [
      { account: line.account_code, cents: line.amount_cents, department: null },
      ...allocations.map(row => ({ account: row.account, cents: String(row.amount * sign), department: null })),
    ] };
    await insertDraft(client, member, entry);
    if (!line.categorization_id) {
      await client.query("update statement_lines set categorization_journal_id=$4 where workspace_id=$1 and statement_id=$2 and reference=$3",
        [member.workspace_id, id, reference, journal]);
      await client.query("update bank_statements set match_revision=match_revision+1 where workspace_id=$1 and id=$2",
        [member.workspace_id, id]);
    }
    return { id: journal };
  });
}

export async function updateMatch(member: Member, input: Record<string, unknown>, fromRule = false) {
  const id = uuid(input.id);
  const reference = field(input.reference, "bank reference", 100);
  const match = input.journal === null ? null : uuid(input.journal);
  const line = input.line;
  if (match && (!Number.isInteger(line) || Number(line) < 1 || Number(line) > 100)) {
    throw new Problem(400, "Select a journal line.");
  }
  const payout = input.payoutSources === undefined ? null : parsePayoutSources(input.payoutSources);
  if (fromRule && (!match || payout || !Number.isSafeInteger(input.matchRevision))) {
    throw new Problem(400, "Review the saved rule suggestion before confirming its match.");
  }
  if (payout && (!match || !Number.isSafeInteger(input.matchRevision))) {
    throw new Problem(400, "Choose a posted deposit and reload the statement before matching.");
  }
  return transaction(async client => {
    const lock = await requireOpen(client, member);
    const { rows: statements } = await client.query(
      "select account_code, ends_on::text, reconciled_at, match_revision from bank_statements where workspace_id=$1 and id=$2",
      [member.workspace_id, id]);
    const statement = statements[0];
    if (!statement) throw new Problem(404, "Statement unavailable.");
    if (statement.reconciled_at || (lock && statement.ends_on <= lock)) throw new Problem(409, "This statement is closed.");
    const current = await client.query<{ id: string; line_no: number }>(`
      select source.journal_id as id,source.line_no
      from statement_payout_sources source
      join statement_lines sl using(workspace_id,account_code,reference)
      where sl.workspace_id=$1 and sl.statement_id=$2 and sl.reference=$3
    `, [member.workspace_id, id, reference]);
    if (match && current.rowCount) {
      if (payout && current.rowCount === payout.length &&
          payout.every(source => current.rows.some(row => row.id === source.id && row.line_no === source.line_no))) {
        const saved = await client.query(
          "select 1 from statement_lines where workspace_id=$1 and statement_id=$2 and reference=$3 and journal_id=$4 and journal_line_no=$5",
          [member.workspace_id, id, reference, match, line]);
        if (saved.rowCount) return { matched: true };
      }
      throw new Problem(409, "Clear the existing grouped payout before changing its sources.");
    }
    if ((current.rows.length || input.matchRevision !== undefined) && input.matchRevision !== statement.match_revision) {
      throw new Problem(409, "Matches changed. Reload the statement and review them again.");
    }
    if (fromRule) {
      const preview = await bankRulePreview(member, id, client);
      if (!preview.suggestions.some((pair: { reference: string; journal: string; line: number }) =>
        pair.reference === reference && pair.journal === match && pair.line === line)) {
        throw new Problem(409, "The bank rule suggestion changed. Review suggestions again.");
      }
    }
    if (match) {
      const valid = await client.query(
        `select 1 from statement_lines sl
         join journal_lines l on l.workspace_id=sl.workspace_id and l.journal_id=$4 and l.line_no=$5
           and l.account_code=sl.account_code and l.amount_cents=sl.amount_cents
         join journals j on j.workspace_id=l.workspace_id and j.id=l.journal_id and j.posted_at is not null and j.book_date <= $6
         left join journals category on category.workspace_id=sl.workspace_id and category.id=sl.categorization_journal_id
           and category.rejected_at is null
         where sl.workspace_id=$1 and sl.statement_id=$2 and sl.reference=$3
           and (category.id is null or (category.id=j.id and not $7::boolean))
           and not exists (select 1 from statement_lines owner where owner.workspace_id=j.workspace_id
             and owner.categorization_journal_id=j.id and (owner.statement_id,owner.reference)<>(sl.statement_id,sl.reference))
           and not exists (select 1 from statement_payout_sources used where used.workspace_id=l.workspace_id
             and used.journal_id=l.journal_id and used.line_no=l.line_no)
           and not exists (select 1 from statement_lines other where other.workspace_id=l.workspace_id and other.journal_id=l.journal_id
             and other.journal_line_no=l.line_no and (other.statement_id,other.reference)<>(sl.statement_id,sl.reference))`,
        [member.workspace_id, id, reference, match, line, statement.ends_on, Boolean(payout)]);
      if (!valid.rowCount) throw new Problem(409, "Choose an available posted line with the same amount.");
    }
    if (payout && match) {
      const unmatched = await client.query(
        "select 1 from statement_lines where workspace_id=$1 and statement_id=$2 and reference=$3 and journal_id is null",
        [member.workspace_id, id, reference]);
      if (!unmatched.rowCount) throw new Problem(409, "Clear the existing bank match before grouping this payout.");
      await addPayoutSources(client, member, { id, reference, cash: { id: match, line_no: Number(line) } }, payout);
    }
    if (!match && current.rowCount) {
      await client.query("delete from statement_payout_sources where workspace_id=$1 and account_code=$2 and reference=$3",
        [member.workspace_id, statement.account_code, reference]);
    }
    const result = await client.query(
      "update statement_lines set journal_id=$4,journal_line_no=$5 where workspace_id=$1 and statement_id=$2 and reference=$3",
      [member.workspace_id, id, reference, match, match ? line : null]);
    if (!result.rowCount) throw new Problem(404, "Bank transaction unavailable.");
    await client.query("update bank_statements set match_revision=match_revision+1 where workspace_id=$1 and id=$2",
      [member.workspace_id, id]);
    await audit(client, member, payout ? "statement.payout-matched" : match ? "statement.matched" : "statement.unmatched", id + "/" + reference);
    return { matched: Boolean(match) };
  });
}

export async function reconcile(member: Member, input: unknown, matchRevision: unknown) {
  const id = uuid(input);
  if (member.role === "preparer") throw new Problem(403, "A reviewer must reconcile the statement.");
  return transaction(async client => {
    const lock = await requireOpen(client, member);
    const { rows } = await client.query(
      `select account_code,starts_on::text,ends_on::text,opening_cents::text,closing_cents::text,
       imported_by,reconciled_by,match_revision from bank_statements where workspace_id=$1 and id=$2`, [member.workspace_id, id]);
    const statement = rows[0];
    if (!statement) throw new Problem(404, "Statement unavailable.");
    if (statement.reconciled_by === member.uid) return { id };
    if (statement.reconciled_by || (lock && statement.ends_on <= lock)) throw new Problem(409, "This statement is closed.");
    if (statement.imported_by === member.uid) throw new Problem(403, "Ask another reviewer to reconcile your statement.");
    if (statement.match_revision !== matchRevision) throw new Problem(409, "Matches changed. Reload the statement and review them again.");
    const prior = await client.query(
      `select closing_cents::text,reconciled_at from bank_statements
       where workspace_id=$1 and account_code=$2 and ends_on < $3 order by ends_on desc limit 1`,
      [member.workspace_id, statement.account_code, statement.starts_on]);
    if (prior.rows[0] && (!prior.rows[0].reconciled_at || prior.rows[0].closing_cents !== statement.opening_cents)) {
      throw new Problem(409, "The prior statement must be reconciled and carry this opening balance.");
    }
    const result = await client.query(
      `select count(*) filter(where sl.journal_id is null)::int as unmatched,
         coalesce(sum(l.amount_cents),0)::text as matched_cents from statement_lines sl
       left join journal_lines l on l.workspace_id=sl.workspace_id and l.journal_id=sl.journal_id and l.line_no=sl.journal_line_no
       where sl.workspace_id=$1 and sl.statement_id=$2`, [member.workspace_id, id]);
    if (result.rows[0].unmatched || BigInt(statement.opening_cents) + BigInt(result.rows[0].matched_cents) !== BigInt(statement.closing_cents)) {
      throw new Problem(409, "Match every bank transaction and resolve the statement difference.");
    }
    await saveReconciliationReport(client, member, id, statement);
    await client.query("update bank_statements set reconciled_by=$3,reconciled_at=now() where workspace_id=$1 and id=$2",
      [member.workspace_id, id, member.uid]);
    await audit(client, member, "statement.reconciled", id);
    return { id };
  });
}
