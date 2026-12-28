import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { db } from "./db";
import { Problem, uuid } from "./http";
import type { Member } from "./ledger";

export type ReconciliationLine = { journal_id: string; line_no: number; memo: string; book_date: string; cents: string };
type Matched = ReconciliationLine & { reference: string; bank_date: string };
export type ReconciliationReport = {
  account: string;
  startsOn: string;
  endsOn: string;
  statementClose: string;
  ledgerClose: string;
  outstandingNet: string;
  unexplained: string;
  matched: Matched[];
  outstanding: ReconciliationLine[];
};
type Statement = { account_code: string; starts_on: string; ends_on: string; closing_cents: string };
export type ReconciliationReview = { report: ReconciliationReport; reviewToken: string; approvedLedgerClose: string };
export type SavedReconciliationReport = ReconciliationReport & { reapproved?: true };

function postedBalance(workspace: string, account: string, through: string) {
  return `(
    select coalesce(sum(l.amount_cents),0)::text
    from journal_lines l join journals j on j.workspace_id=l.workspace_id and j.id=l.journal_id
    where l.workspace_id=${workspace} and l.account_code=${account} and j.book_date<=${through} and j.posted_at is not null
  )`;
}

export async function requireCurrentReconciliations(client: PoolClient, member: Member, from: string | null, through: string) {
  const { rows: [stale] } = await client.query<{ account_code: string; ends_on: string }>(`
    select s.account_code, s.ends_on::text
    from bank_statements s
    join bank_reconciliation_current_reports r on (r.workspace_id,r.statement_id)=(s.workspace_id,s.id)
    where s.workspace_id=$1 and s.ends_on<=$2 and ($3::date is null or s.ends_on>$3)
      and s.reconciled_at is not null and s.voided_at is null
      and r.snapshot->>'ledgerClose' is distinct from ${postedBalance("s.workspace_id", "s.account_code", "s.ends_on")}
    order by s.ends_on,s.id
    limit 1
  `, [member.workspace_id, through, from]);
  if (stale) {
    throw new Problem(409, `Review and reapprove the reconciliation for account ${stale.account_code} through ${stale.ends_on} before closing this period.`,
      "stale-reconciliation");
  }
}

export async function approvedLedgerClose(client: PoolClient, member: Member, id: string) {
  const { rows: [row] } = await client.query<{ balance: string }>(
    "select snapshot->>'ledgerClose' as balance from bank_reconciliation_current_reports where workspace_id=$1 and statement_id=$2",
    [member.workspace_id, id]);
  return row?.balance;
}

export async function buildReconciliationReport(client: PoolClient, member: Member, id: string, statement: Statement) {
  const args = [member.workspace_id, id, statement.account_code, statement.ends_on];
  const { rows: [ledger] } = await client.query<{ balance: string }>(
    `select ${postedBalance("$1", "$2", "$3")} as balance`, [member.workspace_id, statement.account_code, statement.ends_on]);
  const { rows: matched } = await client.query<Matched>(`
    select sl.reference,sl.bank_date::text,l.journal_id,l.line_no,j.memo,j.book_date::text,l.amount_cents::text as cents
    from statement_lines sl
    join journal_lines l on l.workspace_id=sl.workspace_id and l.journal_id=sl.journal_id and l.line_no=sl.journal_line_no
    join journals j on j.workspace_id=l.workspace_id and j.id=l.journal_id
    where sl.workspace_id=$1 and sl.statement_id=$2
    order by sl.bank_date,sl.reference
  `, args.slice(0, 2));
  const { rows: outstanding } = await client.query<ReconciliationLine>(`
    with covered as (
      select min(starts_on) as first_date from bank_statements
      where workspace_id=$1 and account_code=$3 and ends_on<=$4 and (reconciled_at is not null or id=$2)
    )
    select l.journal_id,l.line_no,j.memo,j.book_date::text,l.amount_cents::text as cents
    from journal_lines l join journals j on j.workspace_id=l.workspace_id and j.id=l.journal_id
    cross join covered
    where l.workspace_id=$1 and l.account_code=$3 and j.book_date between covered.first_date and $4
      and j.posted_at is not null
      and not exists (
        select 1 from statement_lines sl join bank_statements s on s.workspace_id=sl.workspace_id and s.id=sl.statement_id
        where sl.workspace_id=l.workspace_id and sl.journal_id=l.journal_id and sl.journal_line_no=l.line_no
          and s.ends_on<=$4 and (s.reconciled_at is not null or s.id=$2)
      )
    order by j.book_date,l.journal_id,l.line_no
  `, args);
  const outstandingNet = outstanding.reduce((net, row) => net + BigInt(row.cents), 0n);
  const unexplained = BigInt(statement.closing_cents) - BigInt(ledger.balance) + outstandingNet;
  const snapshot: ReconciliationReport = {
    account: statement.account_code, startsOn: statement.starts_on, endsOn: statement.ends_on,
    statementClose: statement.closing_cents, ledgerClose: ledger.balance,
    outstandingNet: String(outstandingNet), unexplained: String(unexplained), matched, outstanding,
  };
  return snapshot;
}

export function reconciliationReviewToken(id: string, snapshot: ReconciliationReport) {
  return createHash("sha256").update(JSON.stringify([id, snapshot])).digest("hex");
}

export async function saveReconciliationReport(client: PoolClient, member: Member, id: string, snapshot: ReconciliationReport, reapproval = false) {
  if (snapshot.unexplained !== "0") throw new Problem(409, "Resolve the unexplained ledger difference before reconciling.");
  if (reapproval) {
    await client.query(
      "insert into bank_reconciliation_reapprovals(workspace_id,statement_id,snapshot,approved_by) values ($1,$2,$3,$4)",
      [member.workspace_id, id, JSON.stringify(snapshot), member.uid]);
    return;
  }
  await client.query("insert into bank_reconciliation_reports(workspace_id,statement_id,snapshot) values ($1,$2,$3)",
    [member.workspace_id, id, JSON.stringify(snapshot)]);
}

export async function reconciliationReport(member: Member, input: unknown, original = false): Promise<SavedReconciliationReport> {
  if (member.role === "preparer" || member.role === "department-reader") {
    throw new Problem(403, "A controller or reviewer can read the saved reconciliation report.");
  }
  const { rows: [row] } = await db().query<{ snapshot: ReconciliationReport; reapproved: boolean }>(original
    ? "select snapshot, false as reapproved from bank_reconciliation_reports where workspace_id=$1 and statement_id=$2"
    : "select snapshot, reapproved from bank_reconciliation_current_reports where workspace_id=$1 and statement_id=$2",
  [member.workspace_id, uuid(input)]);
  if (!row) throw new Problem(404, "No report was saved for this statement.");
  return row.reapproved ? { ...row.snapshot, reapproved: true } : row.snapshot;
}

function csvCell(value: string) {
  const text = /^[\s\u0000-\u0020]*[=+\-@]/u.test(value) && !/^-?\d+$/.test(value) ? "'" + value : value;
  return '"' + text.replaceAll('"', '""') + '"';
}

export function reconciliationCsv(report: ReconciliationReport): Response {
  const rows = [
    ["Account", "From", "Through", "Statement close (cents)", "Ledger close (cents)", "Outstanding net (cents)", "Unexplained (cents)"],
    [report.account, report.startsOn, report.endsOn, report.statementClose, report.ledgerClose, report.outstandingNet, report.unexplained],
    [],
    ["State", "Bank reference", "Bank date", "Journal date", "Memo", "Journal", "Line", "Cents"],
    ...report.matched.map(line => ["Matched", line.reference, line.bank_date, line.book_date, line.memo, line.journal_id, String(line.line_no), line.cents]),
    ...report.outstanding.map(line => ["Outstanding", "", "", line.book_date, line.memo, line.journal_id, String(line.line_no), line.cents]),
  ];
  return new Response(rows.map(row => row.map(csvCell).join(",")).join("\r\n") + "\r\n", { headers: {
    "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="reconciliation.csv"',
    "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
  } });
}
