import { hasReversibleLines } from "../lib/journal-lines";
import type { PoolClient } from "pg";
import { db, transaction } from "./db";
import { requirePayoutReversalDate } from "./payouts";
import { bookDate, field, Problem, uuid } from "./http";
import { requireCurrentReconciliations } from "./reconciliation-report";

export type Role = "controller" | "reviewer" | "preparer" | "department-reader";
export type Member = { uid: string; workspace_id: string; role: Role };
export type Line = { account: string; cents: string; department: string | null };
export type Entry = { id: string; book_date: string; memo: string; lines: Line[]; location?: string | null; opening_balance?: boolean };
export type StoreLocation = { id: string; name: string };
const invoiceJournal = "exists (select 1 from open_items i where (i.workspace_id,i.id)=(j.workspace_id,j.id) and i.kind='receivable')";
const standaloneJournal = `j.reverses is null
  and not exists (select 1 from journal_batch_items b where b.workspace_id=j.workspace_id and b.journal_id=j.id)
  and not exists (select 1 from open_items i where i.workspace_id=j.workspace_id and i.id=j.id)
  and not exists (select 1 from item_settlements s where s.workspace_id=j.workspace_id and s.id=j.id)
  and not exists (select 1 from customer_receipts r where r.workspace_id=j.workspace_id and r.id=j.id)`;
const receiptJournal = `exists (select 1 from customer_receipts r where r.workspace_id=j.workspace_id and r.id=j.id)
  or exists (select 1 from item_settlements s where s.workspace_id=j.workspace_id and s.id=j.id and s.receipt_id is not null)`;

const starterAccounts = [
  ["1000", "Operating cash", "asset"],
  ["1100", "Accounts receivable", "asset"],
  ["2000", "Accounts payable", "liability"],
  ["2100", "Credit card payable", "liability"],
  ["2300", "Sales tax payable", "liability"],
  ["3000", "Contributed capital", "equity"],
  ["4000", "Service revenue", "income"],
  ["5000", "Payroll expense", "expense"],
  ["6100", "Operating expense", "expense"],
];

export async function seedAccounts(client: PoolClient, workspace: string) {
  for (const [code, name, kind] of starterAccounts) {
    await client.query(
      "insert into accounts (workspace_id,code,name,kind,bank_account) values ($1,$2,$3,$4,$5) on conflict do nothing",
      [workspace, code, name, kind, code === "1000" || code === "2100"]);
  }
  await client.query(
    `insert into accounts (workspace_id,code,name,kind,unapplied_receipts)
     values ($1,'2200','Unapplied customer receipts','liability',true)`, [workspace]);
  await client.query(
    `insert into departments (workspace_id,code,name) values
       ($1,'FIN','Finance'),($1,'OPS','Operations'),($1,'ENG','Engineering'),($1,'SAL','Sales') on conflict do nothing`,
    [workspace]);
}

export function parseLines(input: unknown): Line[] {
  if (!Array.isArray(input) || input.length < 2 || input.length > 100) {
    throw new Problem(400, "Enter between 2 and 100 journal lines.");
  }
  const lines = input.map((line) => {
    if (!line || typeof line !== "object") throw new Problem(400, "A journal line is invalid.");
    const account = field(line.account, "account", 20);
    const amount = field(line.amount, "amount", 18);
    if (!/^-?\d{1,12}(\.\d{1,2})?$/.test(amount)) throw new Problem(400, "Enter exact dollar amounts with up to two decimal places.");
    const [whole, fraction = ""] = amount.replace(/^-/, "").split(".");
    const cents = (BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0"))) * (amount.startsWith("-") ? -1n : 1n);
    if (!cents) throw new Problem(400, "Each journal line needs a nonzero amount.");
    return { account, cents: String(cents), department: line.department ? field(line.department, "department", 16) : null };
  });
  if (lines.reduce((net, line) => net + BigInt(line.cents), 0n)) {
    throw new Problem(400, "Debits and credits must balance.");
  }
  return lines;
}

export async function requireOpen(client: PoolClient, member: Member, date?: string) {
  const result = await client.query<{ locked_through: string | null }>(
    "select locked_through::text from workspaces where id=$1 for update", [member.workspace_id]);
  if (date && result.rows[0].locked_through && date <= result.rows[0].locked_through) {
    throw new Problem(409, "This period is locked.");
  }
  return result.rows[0].locked_through;
}

export async function audit(client: PoolClient, member: Member, action: string, target: string) {
  await client.query("insert into audit_events (workspace_id,actor,action,target) values ($1,$2,$3,$4)",
    [member.workspace_id, member.uid, action, target]);
}

export async function insertDraft(client: PoolClient, member: Member, entry: Entry, reverses: string | null = null) {
  const openingBalance = entry.opening_balance ?? false;
  const location = entry.location ?? null;
  const { rows: [prior] } = await client.query(
    "select book_date::text, memo, created_by, reverses, rejected_at, opening_balance, location_id from journals where workspace_id=$1 and id=$2",
    [member.workspace_id, entry.id]);
  if (prior) {
    if (prior.rejected_at) throw new Problem(409, "This journal has been rejected.");
    const previous = await client.query(
      `select account_code as account,amount_cents::text as cents,department_code as department from journal_lines where workspace_id=$1 and journal_id=$2 order by line_no`, [member.workspace_id, entry.id]);
    if (prior.created_by === member.uid && prior.book_date === entry.book_date && prior.memo === entry.memo &&
      prior.reverses === reverses && prior.opening_balance === openingBalance && prior.location_id === location &&
      JSON.stringify(previous.rows) === JSON.stringify(entry.lines)) return;
    throw new Problem(409, "That journal reference is already in use.");
  }
  const accounts = await client.query<{ code: string; unapplied_receipts: boolean }>(
    "select code,unapplied_receipts from accounts where workspace_id=$1 and code=any($2)", [
    member.workspace_id, entry.lines.map(line => line.account),
  ]);
  const codes = new Set(accounts.rows.map(row => row.code));
  if (entry.lines.some(line => !codes.has(line.account))) throw new Problem(400, "Select accounts from this workspace.");
  if (openingBalance && accounts.rows.some(account => account.unapplied_receipts)) {
    throw new Problem(400, "Record unapplied customer receipts in Receivables.", "receivables-control-account");
  }
  await requireJournalDepartments(client, member, entry.lines);
  if (location && !await findStoreLocation(member, location, client)) throw new Problem(400, "Select a store location from this workspace.");
  await client.query(
    "insert into journals (workspace_id,id,book_date,memo,created_by,reverses,location_id,opening_balance) values ($1,$2,$3,$4,$5,$6,$7,$8)",
    [member.workspace_id, entry.id, entry.book_date, entry.memo, member.uid, reverses, location, openingBalance]);
  await insertJournalLines(client, member, entry.id, entry.lines);
  const action = openingBalance ? "journal.opening_balance_drafted" : reverses ? "journal.reversal_drafted" : "journal.drafted";
  await audit(client, member, action, entry.id);
}

export async function requireJournalDepartments(client: PoolClient, member: Member, lines: Line[]) {
  const departments = [...new Set(lines.flatMap(line => line.department ? [line.department] : []))];
  if (departments.length) {
    const found = await client.query("select code from departments where workspace_id=$1 and code=any($2)", [member.workspace_id, departments]);
    if (found.rowCount !== departments.length) throw new Problem(400, "Select a department from this workspace.");
  }
}

export async function insertJournalLines(client: PoolClient, member: Member, id: string, lines: Line[]) {
  await client.query(
    `insert into journal_lines (workspace_id,journal_id,line_no,account_code,amount_cents,department_code)
     select $1,$2,line_number,account,cents,department from unnest($3::text[],$4::bigint[],$5::text[]) with ordinality as line(account,cents,department,line_number)`,
    [member.workspace_id, id, lines.map(line => line.account), lines.map(line => line.cents), lines.map(line => line.department)]);
}

export async function draft(member: Member, body: Record<string, unknown>, openingBalance = false) {
  if (openingBalance && member.role !== "controller") {
    throw new Problem(403, "Only a controller can draft opening balances.");
  }
  const entry = { id: uuid(body.id), book_date: bookDate(body.date), memo: field(body.memo, "memo", 180),
    lines: parseLines(body.lines), opening_balance: openingBalance, location: body.location == null ? null : uuid(body.location) };
  if (entry.lines.some(line => line.account === "1100")) {
    throw new Problem(400, "The Accounts Receivable control account is updated by invoices and their settlements. Record customer invoices in Receivables.", "receivables-control-account");
  }
  if (entry.lines.some(line => line.account === "2000")) {
    throw new Problem(400, "Use a receivable or payable to post to a control account.");
  }
  await transaction(async (client) => {
    await requireOpen(client, member, entry.book_date);
    await insertDraft(client, member, entry);
  });
  return { id: entry.id };
}

export async function post(member: Member, input: unknown, revision?: unknown) {
  if (member.role === "preparer") throw new Problem(403, "A reviewer must post the journal.");
  const id = uuid(input);
  return transaction(async (client) => {
    const lock = await requireOpen(client, member);
    const saved = await client.query(
      `select book_date::text, created_by, posted_at, posted_by, reverses, rejected_at, xmin::text as revision,
        ${invoiceJournal} as is_invoice
       from journals j where workspace_id=$1 and id=$2`,
      [member.workspace_id, id]);
    const entry = saved.rows[0];
    if (!entry) throw new Problem(404, "Journal unavailable.");
    if (entry.rejected_at) throw new Problem(409, "This journal has been rejected.");
    if (entry.posted_at) {
      if (entry.posted_by === member.uid) return { id };
      throw new Problem(409, "This journal has already been posted.");
    }
    if (entry.created_by === member.uid) throw new Problem(403, "Ask another reviewer to post your journal.");
    if (entry.is_invoice && revision === undefined) {
      throw new Problem(409, "Reload the invoice journal and review the current draft before posting.");
    }
    if (revision !== undefined && entry.revision !== revision) throw new Problem(409, "This draft changed. Reload the journal and review it before posting.");
    if ((await client.query("select 1 from journal_batch_items where workspace_id=$1 and journal_id=$2", [member.workspace_id,id])).rowCount) {
      throw new Problem(409, "Review this journal as part of its import batch.");
    }
    if (lock && entry.book_date <= lock) throw new Problem(409, "This period is locked.");
    if (entry.reverses) await requirePayoutReversalDate(client, member, entry.reverses, entry.book_date);
    const balance = await client.query(
      "select count(*)::int as lines, coalesce(sum(amount_cents),0)::text as net from journal_lines where workspace_id=$1 and journal_id=$2",
      [member.workspace_id, id]);
    if (balance.rows[0].lines < 2 || balance.rows[0].net !== "0") throw new Problem(409, "The journal does not balance.");
    await client.query("update journals set posted_by=$3,posted_at=now() where workspace_id=$1 and id=$2", [member.workspace_id, id, member.uid]);
    await audit(client, member, "journal.posted", id);
    return { id };
  });
}

export async function reject(member: Member, input: unknown) {
  if (member.role !== "reviewer" && member.role !== "controller") {
    throw new Problem(403, "A reviewer must reject the journal.");
  }
  const id = uuid(input);
  return transaction(async client => {
    const lock = await requireOpen(client, member);
    const { rows: [entry] } = await client.query(
      `select j.book_date::text, j.created_by, j.posted_at, j.rejected_at, (${standaloneJournal}) as standalone,
        (${receiptJournal}) as receipt_journal,
        (select count(*) > 1 from item_settlements s where s.workspace_id=j.workspace_id and s.id=j.id
          and s.kind='payment' and s.payment_method='ach') as ach_batch
       from journals j where j.workspace_id=$1 and j.id=$2`, [member.workspace_id, id]);
    if (!entry) throw new Problem(404, "Journal unavailable.");
    if (entry.created_by === member.uid) throw new Problem(403, "Ask another reviewer to reject your journal.");
    if (entry.rejected_at) return { id };
    if (entry.posted_at) throw new Problem(409, "This journal has already been posted.");
    if (!entry.standalone && !entry.ach_batch && !entry.receipt_journal) throw new Problem(409, "Only standalone drafts can be rejected.");
    if (lock && entry.book_date <= lock) throw new Problem(409, "This period is locked.");
    await client.query("update journals set rejected_at=now() where workspace_id=$1 and id=$2", [member.workspace_id, id]);
    await audit(client, member, "journal.rejected", id);
    return { id };
  });
}

export async function reverse(member: Member, body: Record<string, unknown>) {
  const id = uuid(body.id);
  const source = uuid(body.source);
  const date = bookDate(body.date);
  return transaction(async (client) => {
    await requireOpen(client, member, date);
    const original = await client.query("select book_date::text, memo, location_id from journals where workspace_id=$1 and id=$2 and posted_at is not null",
      [member.workspace_id, source]);
    if (!original.rowCount) throw new Problem(404, "Posted journal unavailable.");
    if (date < original.rows[0].book_date) throw new Problem(400, "The reversal date cannot precede the original journal.");
    const linked = await client.query(
      `select id from open_items where workspace_id=$1 and id=$2
       union all select id from item_settlements where workspace_id=$1 and id=$2
       union all select id from customer_receipts where workspace_id=$1 and id=$2`,
      [member.workspace_id, source]);
    if (linked.rowCount) throw new Problem(409, "Correct this item through its receivable or payable workflow.");
    const previous = await client.query("select id from journals where workspace_id=$1 and reverses=$2", [member.workspace_id, source]);
    if (previous.rowCount && previous.rows[0].id !== id) throw new Problem(409, "A reversal already exists.");
    const { rows: lines } = await client.query<Line>(
      "select account_code as account,(-amount_cents)::text as cents,department_code as department from journal_lines where workspace_id=$1 and journal_id=$2 order by line_no",
      [member.workspace_id, source]);
    if (!hasReversibleLines(lines)) throw new Problem(409, "Cannot reverse a journal with missing or unbalanced lines.");
    await insertDraft(client, member, { id, book_date: date, memo: `Reversal of ${original.rows[0].memo}`.slice(0, 180),
      lines, location: original.rows[0].location_id }, source);
    return { id };
  });
}

export async function lockPeriod(member: Member, input: unknown) {
  if (member.role !== "controller") throw new Problem(403, "Only a controller can close a period.");
  const date = bookDate(input);
  return transaction(async (client) => {
    const current = await requireOpen(client, member);
    if (current === date) return { lockedThrough: date };
    if (current && current > date) throw new Problem(409, "Choose a date after the current lock.");
    const drafts = await client.query(
      "select 1 from journals where workspace_id=$1 and book_date <= $2 and posted_at is null and rejected_at is null limit 1",
      [member.workspace_id, date]);
    if (drafts.rowCount) throw new Problem(409, "Resolve the outstanding journals before closing this period.");
    const openStatements = await client.query(
      "select 1 from bank_statements where workspace_id=$1 and ends_on <= $2 and reconciled_at is null and voided_at is null limit 1",
      [member.workspace_id, date]);
    if (openStatements.rowCount) throw new Problem(409, "Reconcile outstanding statements before closing this period.");
    await requireCurrentReconciliations(client, member, current, date);
    await client.query("update workspaces set locked_through=$2 where id=$1", [member.workspace_id, date]);
    await audit(client, member, "period.locked", date);
    return { lockedThrough: date };
  });
}

export async function entries(member: Member, id: string | null = null) {
  const result = await db().query(
    `select j.id,j.book_date::text,j.memo,j.created_by,j.posted_at,j.posted_by,j.rejected_at,j.reverses,j.opening_balance,b.batch_id,j.revision,j.location_id as location,
      ${invoiceJournal} as is_invoice,
      exists (select 1 from sales_tax_details t where (t.workspace_id,t.item_id)=(j.workspace_id,j.id)) as tax_bearing,
      (${standaloneJournal}) as standalone,
      (${receiptJournal}) as receipt_journal,
      case when (${receiptJournal}) then
        (select email from members m where m.workspace_id=j.workspace_id and m.uid=j.posted_by)
      end as receipt_reviewer,
      (select json_build_object('receipt',r.id,'receiptReference',r.reference,'invoice',i.id,'invoiceReference',i.reference)
         from item_settlements s
         join customer_receipts r on r.workspace_id=s.workspace_id and r.id=s.receipt_id
         join open_items i on i.workspace_id=s.workspace_id and i.id=s.item_id
         where s.workspace_id=j.workspace_id and s.id=j.id and s.receipt_id is not null) as receipt_allocation,
      (select json_agg(json_build_object('id',i.id,'reference',i.reference,'cents',s.amount_cents::text) order by s.item_id)
         from item_settlements s join open_items i on i.workspace_id=s.workspace_id and i.id=s.item_id
         where s.workspace_id=j.workspace_id and s.id=j.id
         having count(*) > 1 or bool_or(s.kind='payment' and s.payment_method='card' and i.kind='receivable')) as allocations,
      coalesce(json_agg(json_build_object('account',l.account_code,'cents',l.amount_cents::text,'department',l.department_code)
        order by l.line_no) filter (where l.line_no is not null),'[]'::json) as lines
     from (select journals.*,xmin::text as revision from journals where workspace_id=$1 and ($2::uuid is null or id=$2)
           order by book_date desc,created_at desc,id limit 200) j
     left join journal_lines l on l.workspace_id = j.workspace_id and l.journal_id=j.id
     left join journal_batch_items b on b.workspace_id=j.workspace_id and b.journal_id=j.id
     group by j.workspace_id,j.id,j.book_date,j.memo,j.created_by,j.posted_at,j.posted_by,j.rejected_at,j.reverses,j.opening_balance,j.created_at,b.batch_id,j.revision,j.location_id
     order by j.book_date desc,j.created_at desc,j.id`, [member.workspace_id, id]);
  return result.rows;
}

export async function trialBalance(member: Member, input: unknown) {
  const date = bookDate(input);
  const results = await db().query(
    `select a.code,a.name,a.kind,coalesce(sum(l.amount_cents) filter(where j.id is not null),0)::text as cents
     from accounts a
     left join journal_lines l on l.workspace_id=a.workspace_id and l.account_code=a.code
     left join journals j on j.workspace_id=l.workspace_id and j.id=l.journal_id and j.posted_at is not null and j.book_date <= $2
     where a.workspace_id=$1 group by a.code,a.name,a.kind order by a.code`, [member.workspace_id, date]);
  return results.rows;
}

export async function addAccount(member: Member, body: Record<string, unknown>) {
  if (member.role !== "controller") throw new Problem(403, "Only a controller can add accounts.");
  const code = field(body.code, "account code", 16);
  if (!/^\d{3,16}$/.test(code)) throw new Problem(400, "Use 3 to 16 digits for the account code.");
  const name = field(body.name, "account name", 100);
  const kind = body.kind;
  if (typeof kind !== "string" || !["asset","liability","equity","income","expense"].includes(kind)) {
    throw new Problem(400, "Choose an account classification.");
  }
  const bankAccount = body.bankAccount === true;
  if (bankAccount && !["asset","liability"].includes(kind)) {
    throw new Problem(400, "Bank and card accounts must be assets or liabilities.");
  }
  return transaction(async client => {
    await requireOpen(client, member);
    const created = await client.query(
      `insert into accounts (workspace_id,code,name,kind,bank_account) values ($1,$2,$3,$4,$5)
       on conflict do nothing returning code`, [member.workspace_id,code,name,kind,bankAccount]);
    if (!created.rowCount) throw new Problem(409, "This account code already exists.");
    await audit(client, member, "account.added", code);
    return { code };
  });
}

export async function addDepartment(member: Member, body: Record<string, unknown>) {
  if (member.role !== "controller") throw new Problem(403, "Only a controller can add departments.");
  const code = field(body.code, "department code", 16).toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9-]{1,15}$/.test(code)) throw new Problem(400, "Use 2 to 16 letters, digits or hyphens for the department code.");
  const name = field(body.name, "department name", 100);
  return transaction(async client => {
    await requireOpen(client, member);
    const created = await client.query(
      "insert into departments (workspace_id,code,name) values ($1,$2,$3) on conflict do nothing returning code",
      [member.workspace_id,code,name]);
    if (!created.rowCount) throw new Problem(409, "This department code already exists.");
    await audit(client, member, "department.added", code);
    return { code };
  });
}

export async function storeLocations(member: Member) {
  const { rows } = await db().query<StoreLocation>(
    "select id,name from store_locations where workspace_id=$1 order by name,id", [member.workspace_id]);
  return rows;
}

export async function findStoreLocation(member: Member, id: string, client: Pick<PoolClient, "query"> = db()) {
  const { rows: [location] } = await client.query<StoreLocation>(
    "select id,name from store_locations where workspace_id=$1 and id=$2", [member.workspace_id,id]);
  return location;
}

export async function addStoreLocation(member: Member, body: Record<string, unknown>) {
  if (member.role !== "controller") throw new Problem(403, "Only a controller can add store locations.");
  const name = field(body.name, "store location name", 100);
  return transaction(async client => {
    await requireOpen(client, member);
    const { rows: [location] } = await client.query<StoreLocation>(
      "insert into store_locations (workspace_id,name) values ($1,$2) on conflict do nothing returning id,name",
      [member.workspace_id,name]);
    if (!location) throw new Problem(409, "This store location already exists.");
    await audit(client, member, "store_location.added", location.id);
    return location;
  });
}
