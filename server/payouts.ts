import type { Pool, PoolClient } from "pg";
import { db } from "./db";
import { field, Problem, uuid } from "./http";
import type { Member } from "./ledger";

type Connection = Pool | PoolClient;
type JournalLine = { id: string; line_no: number };
type PayoutSource = JournalLine & { memo: string; book_date: string; amount_cents: string };
type PayoutMatch = { id: string; reference: string; cash: JournalLine };

export function journalLine(input: unknown, number: unknown): JournalLine {
  if (typeof number !== "number" || !Number.isInteger(number) || number < 1 || number > 100) {
    throw new Problem(400, "Select a posted journal line.");
  }
  return { id: uuid(input), line_no: number };
}

async function clearingAccount(connection: Connection, member: Member, match: PayoutMatch) {
  const { rows } = await connection.query<{ code: string; name: string; amount_cents: string; through: string }>(
    `select account.code,account.name,sl.amount_cents::text,s.ends_on::text as through
     from statement_lines sl
     join bank_statements s on s.workspace_id=sl.workspace_id and s.id=sl.statement_id
     join journal_lines cash on cash.workspace_id=sl.workspace_id and cash.journal_id=$4 and cash.line_no=$5
       and cash.account_code=sl.account_code and cash.amount_cents=sl.amount_cents
     join accounts bank on bank.workspace_id=cash.workspace_id and bank.code=cash.account_code and bank.kind='asset'
     join journals j on j.workspace_id=cash.workspace_id and j.id=cash.journal_id
       and j.posted_at is not null and j.book_date<=s.ends_on and j.reverses is null
     join journal_lines offset_line on offset_line.workspace_id=j.workspace_id and offset_line.journal_id=j.id
       and offset_line.amount_cents=-cash.amount_cents
     join accounts account on account.workspace_id=offset_line.workspace_id and account.code=offset_line.account_code
       and account.kind='asset' and not account.bank_account and account.code<>'1100'
     where sl.workspace_id=$1 and sl.statement_id=$2 and sl.reference=$3 and sl.amount_cents>0
       and s.reconciled_at is null
       and (select count(*) from journal_lines lines where lines.workspace_id=j.workspace_id and lines.journal_id=j.id)=2
       and not exists (select 1 from journals reversal where reversal.workspace_id=j.workspace_id and reversal.reverses=j.id
         and reversal.posted_at is not null and reversal.book_date<=s.ends_on)`,
    [member.workspace_id, match.id, match.reference, match.cash.id, match.cash.line_no],
  );
  if (!rows.length) throw new Problem(409, "Choose a posted deposit with a single offset to a card clearing asset account.");
  return rows[0];
}

const sourceQuery = `select l.journal_id as id,l.line_no,j.memo,j.book_date::text,l.amount_cents::text
  from journal_lines l
  join journals j on j.workspace_id=l.workspace_id and j.id=l.journal_id
  where l.workspace_id=$1 and l.account_code=$2 and j.book_date<=$3 and l.journal_id<>$4
    and j.posted_at is not null and j.reverses is null
    and not exists (select 1 from statement_lines categorized where categorized.workspace_id=j.workspace_id
       and categorized.categorization_journal_id=j.id)
    and not exists (select 1 from journals reversal where reversal.workspace_id=j.workspace_id and reversal.reverses=j.id
       and reversal.posted_at is not null and reversal.book_date<=$3)
    and not exists (select 1 from statement_payout_sources used where used.workspace_id=l.workspace_id
       and used.journal_id=l.journal_id and used.line_no=l.line_no)
    and (l.amount_cents>0 or exists (
      select 1 from journal_lines fee join accounts expense on expense.workspace_id=fee.workspace_id
        and expense.code=fee.account_code and expense.kind='expense'
      where fee.workspace_id=l.workspace_id and fee.journal_id=l.journal_id and fee.amount_cents=-l.amount_cents
        and (select count(*) from journal_lines lines where lines.workspace_id=l.workspace_id and lines.journal_id=l.journal_id)=2
    ))`;

export async function payoutSources(member: Member, query: URLSearchParams) {
  const cash = journalLine(query.get("journal"), Number(query.get("line")));
  const match = { id: uuid(query.get("id")), reference: field(query.get("reference"), "bank reference", 100), cash };
  const clearing = await clearingAccount(db(), member, match);
  const search = query.get("q")?.trim() ?? "";
  if (search.length > 120 || search.includes("\0")) throw new Problem(400, "Enter a shorter journal search.");
  const { rows } = await db().query<PayoutSource>(sourceQuery + `
    and strpos(lower(j.memo),lower($5))>0
    order by j.book_date desc,l.journal_id,l.line_no limit 51`,
  [member.workspace_id, clearing.code, clearing.through, cash.id, search]);
  return { account: clearing.name, sources: rows.slice(0, 50), more: rows.length > 50 };
}

export function parsePayoutSources(input: unknown) {
  if (!Array.isArray(input) || input.length < 3 || input.length > 50) {
    throw new Problem(400, "Choose at least two gross sales and one processing fee, up to 50 components.");
  }
  const lines = input.map(entry => journalLine(entry?.id, entry?.line_no));
  const keys = new Set(lines.map(line => line.id + ":" + line.line_no));
  if (keys.size !== lines.length || new Set(lines.map(line => line.id)).size !== lines.length) {
    throw new Problem(400, "Select each source journal once.");
  }
  return lines;
}

export async function addPayoutSources(client: PoolClient, member: Member, match: PayoutMatch, lines: JournalLine[]) {
  const clearing = await clearingAccount(client, member, match);
  const { rows } = await client.query<PayoutSource>(sourceQuery + `
    and (l.journal_id,l.line_no) in (
      select choice.id,choice.line_no from jsonb_to_recordset($5) as choice(id uuid,line_no integer)
    )`, [member.workspace_id, clearing.code, clearing.through, match.cash.id, JSON.stringify(lines)]);
  if (rows.length !== lines.length) throw new Problem(409, "One or more selected clearing lines are no longer available.");
  const fees = rows.filter(row => BigInt(row.amount_cents) < 0n);
  if (fees.length !== 1) throw new Problem(400, "Select one separately posted processing fee.");
  const net = rows.reduce((sum, row) => sum + BigInt(row.amount_cents), 0n);
  if (net !== BigInt(clearing.amount_cents)) {
    throw new Problem(409, "The selected sales less the fee must equal the bank deposit.");
  }
  await client.query(`
    insert into statement_payout_sources (workspace_id,account_code,reference,journal_id,line_no)
    select sl.workspace_id,sl.account_code,sl.reference,source.id,source.line_no
    from statement_lines sl cross join jsonb_to_recordset($4) as source(id uuid,line_no integer)
    where sl.workspace_id=$1 and sl.statement_id=$2 and sl.reference=$3`,
  [member.workspace_id, match.id, match.reference, JSON.stringify(lines)]);
}

export async function requirePayoutReversalDate(client: PoolClient, member: Member, journal: string, date: string) {
  const { rows } = await client.query<{ reconciled_at: Date | null }>(
    `select s.reconciled_at
     from statement_payout_sources source
     join statement_lines sl using(workspace_id,account_code,reference)
     join bank_statements s on s.workspace_id=sl.workspace_id and s.id=sl.statement_id
     where source.workspace_id=$1 and (source.journal_id=$2 or sl.journal_id=$2) and $3::date<=s.ends_on
     order by s.reconciled_at nulls last limit 1`, [member.workspace_id, journal, date]);
  if (rows.length) {
    throw new Problem(409, rows[0].reconciled_at
      ? "Use a later reversal date. This journal supports a reviewed grouped payout."
      : "Clear the grouped payout before posting a reversal dated through the statement close.");
  }
}
