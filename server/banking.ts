import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { csvRows } from "./csv";
import { db, transaction } from "./db";
import { bookDate, field, Problem, uuid } from "./http";
import {
  approvedLedgerClose, buildReconciliationReport, reconciliationReviewToken, saveReconciliationReport,
  type ReconciliationReview,
} from "./reconciliation-report";
import { addPayoutSources, parsePayoutSources } from "./payouts";
import { audit, requireOpen, type Member } from "./ledger";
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

const bankHeaders = {
  reference: ["reference", "ref", "transaction id"],
  date: ["date", "transaction date", "posted date"],
  description: ["description", "memo", "details"],
  amount: ["amount", "transaction amount"],
  debit: ["debit", "debit amount"],
  credit: ["credit", "credit amount"],
};
type BankColumn = keyof typeof bankHeaders;

const amountFormats = {
  signed: "Use the sign in the Amount column.",
  "signed-reversed": "Reverse the sign in the Amount column.",
  "debit-negative": "Debits are negative and credits are positive.",
  "debit-positive": "Debits are positive and credits are negative.",
} as const;
type AmountFormat = keyof typeof amountFormats;

function csvAmountFormat(value: unknown): AmountFormat | undefined {
  if (value === undefined) return;
  if (typeof value !== "string" || !Object.hasOwn(amountFormats, value)) {
    throw new Problem(400, "Choose how to interpret the CSV amounts.");
  }
  return value as AmountFormat;
}

function statementColumns(header: string[], format: AmountFormat) {
  const keys: BankColumn[] = ["reference", "date", "description"];
  if (format === "signed" || format === "signed-reversed") keys.push("amount");
  else keys.push("debit", "credit");
  const names = header.map(name => name.trim().toLowerCase().replace(/[\s_-]+/g, " "));
  const positions = new Map<BankColumn, number>();
  for (const key of keys) {
    const matches = names.flatMap((name, index) => bankHeaders[key].includes(name) ? [index] : []);
    if (matches.length !== 1) throw new Problem(400, `Use exactly one column for ${key}.`);
    positions.set(key, matches[0]);
  }
  return positions;
}

function statementDate(value: string, row: number) {
  const date = value.trim();
  if (/^\d{4}\/\d{2}\/\d{2}$/.test(date)) return bookDate(date.replaceAll("/", "-"));
  const slash = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(date);
  if (!slash) return bookDate(date);
  const [, first, second, year] = slash;
  if (Number(first) <= 12 && Number(second) <= 12) {
    throw new Problem(400, `The date on row ${row} is ambiguous. Use YYYY-MM-DD.`);
  }
  const [month, day] = Number(first) > 12 ? [second, first] : [first, second];
  return bookDate(`${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`);
}

function statementAmount(read: (key: BankColumn) => string, format: AmountFormat, row: number) {
  if (format === "signed" || format === "signed-reversed") {
    const amount = cents(read("amount").trim().replace(/^\+(?=\d)/, ""));
    return format === "signed" ? amount : -amount;
  }
  const debit = cents(read("debit").trim() || "0");
  const credit = cents(read("credit").trim() || "0");
  if (debit < 0n || credit < 0n || (debit > 0n) === (credit > 0n)) {
    throw new Problem(400, `Enter one positive debit or credit on row ${row} and leave the other blank or zero.`);
  }
  return format === "debit-positive" ? debit - credit : credit - debit;
}

function statementExclusions(input: unknown, rowCount: number) {
  const exclusions = new Map<number, string>();
  if (input === undefined) return exclusions;
  if (!Array.isArray(input) || input.length > rowCount) throw new Problem(400, "Choose valid rows to exclude.");
  for (const entry of input) {
    if (!entry || !Number.isInteger(entry.row) || entry.row < 2 || entry.row > rowCount + 1 || exclusions.has(entry.row)) {
      throw new Problem(400, "Choose valid rows to exclude.");
    }
    exclusions.set(entry.row, field(entry.reason, "exclusion reason", 200));
  }
  return exclusions;
}

export type ImportExclusions = {
  headers: string[];
  rows: { row: number; reference: string; date: string; label: string; cents: string; reason: string; cells: string[] }[];
};

function parseStatement(body: Record<string, unknown>) {
  const id = uuid(body.id);
  const account = field(body.account, "account", 20);
  const startsOn = bookDate(body.start);
  const endsOn = bookDate(body.end);
  if (startsOn > endsOn) throw new Problem(400, "The closing date must follow the opening date.");
  const opening = cents(body.opening);
  const closing = cents(body.closing);
  const csv = field(body.csv, "bank CSV", 240000);
  const [header = [], ...rows] = csvRows(csv);
  const format = csvAmountFormat(body.csvFormat);
  const strictHeader = "reference,date,description,amount";
  if (rows.length === 0 || rows.length > 2500) throw new Problem(400, "Use 1 to 2,500 transactions.");
  if (!format && header.join(",") !== strictHeader) throw new Problem(400, "Use the required four columns.");
  const columns = statementColumns(header, format ?? "signed");
  const exclusions = statementExclusions(body.exclusions, rows.length);
  const lines: { reference: string; date: string; label: string; cents: string }[] = [];
  const excluded: ImportExclusions["rows"] = [];
  const previewRows = rows.map((row, index) => {
    const number = index + 2;
    if (row.length !== header.length) throw new Problem(400, `Check the columns on row ${number}.`);
    const read = (key: BankColumn) => row[columns.get(key)!];
    const date = format ? statementDate(read("date"), number) : bookDate(row[1]);
    const amount = format ? statementAmount(read, format, number) : cents(row[3]);
    if (date < startsOn || date > endsOn || amount === 0n) {
      throw new Problem(400, `Check the date and amount on row ${index + 2}.`);
    }
    const line = {
      reference: field(read("reference"), "bank reference", 100), date,
      label: field(read("description"), "description", 300), cents: String(amount),
    };
    const reason = exclusions.get(number);
    if (reason) excluded.push({ ...line, row: number, reason, cells: row });
    else lines.push(line);
    return { ...line, row: number, reason: reason ?? null };
  });
  const movement = lines.reduce((total, line) => total + BigInt(line.cents), 0n);
  const difference = opening + movement - closing;
  const problem = !lines.length ? new Problem(400, "Include at least one transaction.")
    : new Set(lines.map(line => line.reference)).size !== lines.length ? new Problem(400, "Included bank references must be unique within a statement.")
    : difference !== 0n ? new Problem(409, "The transactions do not tie to the opening and closing balances.") : null;
  const payload = { account, startsOn, endsOn, opening: String(opening), closing: String(closing), lines };
  const importExclusions: ImportExclusions | null = excluded.length ? { headers: header, rows: excluded } : null;
  // Keep retries for existing imports valid when no rows were excluded.
  const hashPayload = importExclusions ? { ...payload, csv, format, importExclusions } : payload;
  const hash = createHash("sha256").update(JSON.stringify(hashPayload)).digest("hex");
  return { ...payload, id, hash, previewRows, problem, importExclusions, movement: String(movement), difference: String(difference), format,
    mapping: Array.from(columns, ([field, index]) => ({ field, header: header[index].trim() })) };
}

const statementReferenceConflict = "A bank reference is already present on another statement.";

async function checkStatement(client: Pick<PoolClient, "query">, member: Member, data: ReturnType<typeof parseStatement>, lock: string | null) {
  const account = await client.query<{ name: string }>("select name from accounts where workspace_id=$1 and code=$2 and bank_account",
    [member.workspace_id, data.account]);
  if (!account.rowCount) throw new Problem(404, "Choose a bank or card account.");
  const prior = await client.query<{ id: string; source_hash: string; voided_at: Date | null }>(
    `select id,source_hash,voided_at from bank_statements where workspace_id=$1
     and (id=$2 or (voided_at is null and account_code=$3 and starts_on <= $5 and ends_on >= $4))`,
    [member.workspace_id, data.id, data.account, data.startsOn, data.endsOn]);
  if (prior.rows.some(row => row.id === data.id && row.voided_at)) {
    throw new Problem(409, "Start a new import to replace a voided statement.");
  }
  const existing = prior.rows.find(row => row.source_hash === data.hash);
  const accountName = account.rows[0].name;
  if (existing) return { accountName, existingId: existing.id, conflictingReferences: [] };
  if (prior.rowCount) throw new Problem(409, "This account already has a statement covering those dates.");
  if (lock && data.startsOn <= lock) throw new Problem(409, "This statement overlaps a locked period.");
  const { rows } = await client.query<{ reference: string }>(
    "select reference from statement_lines where workspace_id=$1 and account_code=$2 and reference=any($3)",
    [member.workspace_id, data.account, data.lines.map(line => line.reference)]);
  return { accountName, existingId: null, conflictingReferences: rows.map(row => row.reference) };
}

export async function previewStatement(member: Member, body: Record<string, unknown>) {
  const data = parseStatement(body);
  const client = db();
  const { rows } = await client.query<{ locked_through: string | null }>(
    "select locked_through::text from workspaces where id=$1", [member.workspace_id]);
  const { existingId, conflictingReferences } = await checkStatement(client, member, data, rows[0].locked_through);
  const conflicts = new Set(conflictingReferences);
  return {
    startsOn: data.startsOn, endsOn: data.endsOn, opening: data.opening, closing: data.closing, movement: data.movement,
    mapping: data.mapping, amountRule: data.format ? amountFormats[data.format] : amountFormats.signed,
    lines: data.previewRows.map(row => ({ ...row, referenceConflict: !row.reason && conflicts.has(row.reference) })),
    count: data.lines.length, difference: data.difference,
    problem: conflicts.size ? statementReferenceConflict : data.problem?.message ?? null,
    hash: data.hash, alreadyImported: Boolean(existingId),
  };
}

export type StatementImportReceipt = {
  id: string;
  accountName: string;
  startsOn: string;
  endsOn: string;
  lineCount: number;
};

export async function importStatement(member: Member, body: Record<string, unknown>): Promise<StatementImportReceipt> {
  const data = parseStatement(body);
  if (data.problem) throw data.problem;
  if ((data.format || data.importExclusions || body.previewHash !== undefined) && body.previewHash !== data.hash) {
    throw new Problem(409, "Preview the current statement before confirming the import.");
  }
  return transaction(async client => {
    const lock = await requireOpen(client, member);
    const { accountName, existingId, conflictingReferences } = await checkStatement(client, member, data, lock);
    const receipt = { id: existingId ?? data.id, accountName, startsOn: data.startsOn, endsOn: data.endsOn, lineCount: data.lines.length };
    if (existingId) return receipt;
    if (conflictingReferences.length) throw new Problem(409, statementReferenceConflict);
    await client.query(
      `insert into bank_statements (workspace_id,id,account_code,starts_on,ends_on,opening_cents,closing_cents,source_hash,imported_by,import_exclusions)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [member.workspace_id, data.id, data.account, data.startsOn, data.endsOn, data.opening, data.closing, data.hash, member.uid, data.importExclusions]);
    await client.query(
      `insert into statement_lines (workspace_id,statement_id,account_code,reference,bank_date,description,amount_cents)
       select $1,$2,$3,l.reference,l.date,l.label,l.cents
       from jsonb_to_recordset($4) as l(reference text,date date,label text,cents bigint)`,
      [member.workspace_id, data.id, data.account, JSON.stringify(data.lines)]);
    await audit(client, member, "statement.imported", data.id);
    return receipt;
  });
}

export async function listStatements(member: Member) {
  const { rows } = await db().query(
    `select s.id,s.account_code,a.name,s.starts_on::text,s.ends_on::text,s.imported_by,s.reconciled_at,s.voided_at,
       s.opening_cents::text,s.closing_cents::text,count(l.reference) filter(where l.journal_id is null)::int as unmatched
     from bank_statements s join accounts a on a.workspace_id=s.workspace_id and a.code=s.account_code
     left join statement_lines l on l.workspace_id=s.workspace_id and l.statement_id=s.id
     where s.workspace_id=$1 group by s.workspace_id,s.id,a.name order by s.ends_on desc,s.id`,
    [member.workspace_id]);
  return rows;
}

export async function statementDetails(member: Member, input: unknown, client: Pick<PoolClient, "query"> = db()) {
  const id = uuid(input);
  const { rows } = await client.query(
    `select s.match_revision as "matchRevision", s.import_exclusions as "importExclusions",
     s.voided_at as "voidedAt", s.voided_by as "voidedBy", s.void_reason as "voidReason", coalesce(s.voided_lines,(
       select jsonb_agg(l order by l.bank_date,l.reference) from (
         select sl.reference,sl.bank_date::text,sl.description,sl.amount_cents::text,sl.journal_id,sl.journal_line_no,j.memo,
           coalesce((select json_agg(json_build_object('id',source.journal_id,'line_no',source.line_no,
             'memo',entry.memo,'book_date',entry.book_date,'amount_cents',line.amount_cents::text,
             'account',line.account_code) order by line.amount_cents<0,entry.book_date,source.journal_id)
             from statement_payout_sources source
             join journal_lines line using(workspace_id,journal_id,line_no)
             join journals entry on entry.workspace_id=source.workspace_id and entry.id=source.journal_id
             where source.workspace_id=sl.workspace_id and source.account_code=sl.account_code and source.reference=sl.reference
           ), '[]'::json) as payout_sources
         from statement_lines sl left join journals j on j.workspace_id=sl.workspace_id and j.id=sl.journal_id
         where sl.workspace_id=s.workspace_id and sl.statement_id=s.id
       ) l
     ), '[]'::jsonb) as lines
     from bank_statements s where s.workspace_id=$1 and s.id=$2`, [member.workspace_id, id]);
  if (!rows.length) throw new Problem(404, "Statement unavailable.");
  return rows[0];
}

export async function candidates(member: Member, input: unknown, ref: unknown) {
  const id = uuid(input);
  const reference = field(ref, "bank reference", 100);
  const { rows } = await db().query(
    `select j.id,j.memo,j.book_date::text,l.line_no from statement_lines sl
     join bank_statements s on s.workspace_id=sl.workspace_id and s.id=sl.statement_id and s.reconciled_at is null
     join journal_lines l on l.workspace_id=sl.workspace_id and l.account_code=sl.account_code and l.amount_cents=sl.amount_cents
     join journals j on j.workspace_id=l.workspace_id and j.id=l.journal_id and j.posted_at is not null and j.book_date<=s.ends_on
     where sl.workspace_id=$1 and sl.statement_id=$2 and sl.reference=$3
       and not exists (select 1 from statement_lines matched where matched.workspace_id=l.workspace_id and matched.journal_id=l.journal_id and matched.journal_line_no=l.line_no)
     order by abs(j.book_date-sl.bank_date),j.id,l.line_no limit 50`, [member.workspace_id, id, reference]);
  return rows;
}

const suggestionLimit = 100;

type SuggestionLine = { reference: string; description: string; date: string; amount: string };
type Match = { reference: string; journal: string; line: number };
export type MatchPreview = {
  matchRevision: number;
  truncated: boolean;
  suggestions: (SuggestionLine & Match & { memo: string })[];
  exceptions: (SuggestionLine & { reason: "ambiguous" | "used" | "unavailable" })[];
};

export async function previewMatches(member: Member, input: unknown, client?: PoolClient): Promise<MatchPreview> {
  const id = uuid(input);
  // Count competing bank rows across the statement before limiting the preview.
  const { rows: [preview] } = await (client ?? db()).query<MatchPreview>(
    `with statement as (
       select id,workspace_id,match_revision from bank_statements
       where workspace_id=$1 and id=$2 and reconciled_at is null and voided_at is null
     ), unmatched as (
       select sl.workspace_id,sl.account_code,sl.reference,sl.description,sl.bank_date,sl.amount_cents,
         count(*) over (partition by sl.bank_date,sl.amount_cents) as bank_count
       from statement s join statement_lines sl on sl.workspace_id=s.workspace_id and sl.statement_id=s.id
       where sl.journal_id is null order by sl.bank_date,sl.reference limit $3
     ), bounded as (
       select * from unmatched order by bank_date,reference limit ($3-1)
     ), choices as (
       select b.reference,b.description,b.bank_date::text as date,b.amount_cents::text as amount,b.bank_count,
         candidate.journal,candidate.line,candidate.memo,candidate.available,
         count(candidate.journal) over (partition by b.reference) as journal_count
       from bounded b
       left join lateral (
         select j.id as journal,l.line_no as line,j.memo,
           not exists (select 1 from statement_lines used where used.workspace_id=l.workspace_id
             and used.journal_id=l.journal_id and used.journal_line_no=l.line_no)
           and not exists (select 1 from statement_payout_sources used where used.workspace_id=l.workspace_id
             and used.journal_id=l.journal_id and used.line_no=l.line_no) as available
         from journal_lines l join journals j on j.workspace_id=l.workspace_id and j.id=l.journal_id
         where b.bank_count=1 and l.workspace_id=b.workspace_id and l.account_code=b.account_code
           and l.amount_cents=b.amount_cents and j.posted_at is not null and j.book_date=b.bank_date
         limit 2
       ) candidate on true
     ), exceptions as (
       select distinct reference,description,date,amount,
         case when bank_count>1 or journal_count>1 then 'ambiguous'
              when journal_count=1 then 'used' else 'unavailable' end as reason
       from choices where journal_count<>1 or not available
     )
     select s.match_revision as "matchRevision", (select count(*)=$3 from unmatched) as truncated,
       coalesce((select json_agg(json_build_object('reference',reference,'description',description,'date',date,
         'amount',amount,'journal',journal,'line',line,'memo',memo) order by date,reference)
         from choices where journal_count=1 and available), '[]'::json) as suggestions,
       coalesce((select json_agg(e order by e.date,e.reference) from exceptions e), '[]'::json) as exceptions
     from statement s`, [member.workspace_id, id, suggestionLimit + 1]);
  if (!preview) throw new Problem(404, "Open statement unavailable.");
  return preview;
}

async function openStatementForMatch(client: PoolClient, member: Member, id: string) {
  const lock = await requireOpen(client, member);
  const { rows: [statement] } = await client.query(
    "select account_code, ends_on::text, reconciled_at, voided_at, match_revision from bank_statements where workspace_id=$1 and id=$2",
    [member.workspace_id, id]);
  if (!statement) throw new Problem(404, "Statement unavailable.");
  if (statement.reconciled_at || statement.voided_at || (lock && statement.ends_on <= lock)) {
    throw new Problem(409, "This statement is closed.");
  }
  return statement;
}

function matchLine(value: unknown) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 100) {
    throw new Problem(400, "Select a journal line.");
  }
  return value;
}

async function validateMatch(client: PoolClient, member: Member, id: string, endsOn: string, match: Match) {
  const valid = await client.query(
    `select 1 from statement_lines sl
     join journal_lines l on l.workspace_id=sl.workspace_id and l.journal_id=$4 and l.line_no=$5
       and l.account_code=sl.account_code and l.amount_cents=sl.amount_cents
     join journals j on j.workspace_id=l.workspace_id and j.id=l.journal_id and j.posted_at is not null and j.book_date <= $6
     where sl.workspace_id=$1 and sl.statement_id=$2 and sl.reference=$3
       and not exists (select 1 from statement_lines other where other.workspace_id=l.workspace_id and other.journal_id=l.journal_id
         and other.journal_line_no=l.line_no and (other.statement_id,other.reference)<>(sl.statement_id,sl.reference))`,
    [member.workspace_id, id, match.reference, match.journal, match.line, endsOn]);
  if (!valid.rowCount) throw new Problem(409, "Choose an available posted line with the same amount.");
}

async function saveMatch(client: PoolClient, member: Member, id: string, reference: string, journal: string | null, line: number | null, payout: boolean) {
  const result = await client.query(
    "update statement_lines set journal_id=$4,journal_line_no=$5 where workspace_id=$1 and statement_id=$2 and reference=$3",
    [member.workspace_id, id, reference, journal, line]);
  if (!result.rowCount) throw new Problem(404, "Bank transaction unavailable.");
  await client.query("update bank_statements set match_revision=match_revision+1 where workspace_id=$1 and id=$2",
    [member.workspace_id, id]);
  await audit(client, member, payout ? "statement.payout-matched" : journal ? "statement.matched" : "statement.unmatched", id + "/" + reference);
}

export async function confirmMatches(member: Member, input: Record<string, unknown>) {
  const id = uuid(input.id);
  const { matches, matchRevision } = input;
  if (!Number.isSafeInteger(matchRevision) || !Array.isArray(matches) || matches.length < 1 || matches.length > suggestionLimit) {
    throw new Problem(400, "Review the suggested matches before confirming.");
  }
  const selected: Match[] = matches.map((item: unknown) => {
    if (!item || typeof item !== "object") throw new Problem(400, "Choose valid suggested matches.");
    const { reference, journal, line } = item as Record<string, unknown>;
    return { reference: field(reference, "bank reference", 100), journal: uuid(journal), line: matchLine(line) };
  });
  if (new Set(selected.map(match => match.reference)).size !== selected.length) {
    throw new Problem(400, "Select each suggested match only once.");
  }
  return transaction(async client => {
    const statement = await openStatementForMatch(client, member, id);
    if (matchRevision !== statement.match_revision) {
      throw new Problem(409, "Matches changed. Reload the statement and review them again.");
    }
    const preview = await previewMatches(member, id, client);
    const available = new Map(preview.suggestions.map(match => [match.reference, match]));
    for (const match of selected) {
      const candidate = available.get(match.reference);
      if (candidate?.journal !== match.journal || candidate.line !== match.line) {
        throw new Problem(409, "Suggested matches changed. Preview the statement again.");
      }
      await validateMatch(client, member, id, statement.ends_on, match);
      await saveMatch(client, member, id, match.reference, match.journal, match.line, false);
    }
    return { matched: selected.length };
  });
}

export async function updateMatch(member: Member, input: Record<string, unknown>, fromRule = false) {
  const id = uuid(input.id);
  const reference = field(input.reference, "bank reference", 100);
  const match = input.journal === null ? null : uuid(input.journal);
  const line = match ? matchLine(input.line) : null;
  const payout = input.payoutSources === undefined ? null : parsePayoutSources(input.payoutSources);
  if (fromRule && (!match || payout || !Number.isSafeInteger(input.matchRevision))) {
    throw new Problem(400, "Review the saved rule suggestion before confirming its match.");
  }
  if (payout && (!match || !Number.isSafeInteger(input.matchRevision))) {
    throw new Problem(400, "Choose a posted deposit and reload the statement before matching.");
  }
  return transaction(async client => {
    const statement = await openStatementForMatch(client, member, id);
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
    if (match && line !== null) await validateMatch(client, member, id, statement.ends_on, { reference, journal: match, line });
    if (payout && match && line !== null) {
      const unmatched = await client.query(
        "select 1 from statement_lines where workspace_id=$1 and statement_id=$2 and reference=$3 and journal_id is null",
        [member.workspace_id, id, reference]);
      if (!unmatched.rowCount) throw new Problem(409, "Clear the existing bank match before grouping this payout.");
      await addPayoutSources(client, member, { id, reference, cash: { id: match, line_no: line } }, payout);
    }
    if (!match && current.rowCount) {
      await client.query("delete from statement_payout_sources where workspace_id=$1 and account_code=$2 and reference=$3",
        [member.workspace_id, statement.account_code, reference]);
    }
    await saveMatch(client, member, id, reference, match, line, Boolean(payout));
    return { matched: Boolean(match) };
  });
}

export async function voidStatement(member: Member, body: Record<string, unknown>) {
  if (member.role !== "reviewer" && member.role !== "controller") {
    throw new Problem(403, "A reviewer or controller must void the statement.");
  }
  const id = uuid(body.id);
  const reason = field(body.reason, "void reason", 200);
  const workspace = member.workspace_id;
  return transaction(async client => {
    const lock = await requireOpen(client, member);
    const { rows: [statement] } = await client.query(
      `select ends_on::text, imported_by, reconciled_at, voided_by, void_reason, match_revision
       from bank_statements where workspace_id=$1 and id=$2`, [workspace, id]);
    if (!statement) throw new Problem(404, "Statement unavailable.");
    if (statement.imported_by === member.uid) throw new Problem(403, "Ask another reviewer to void your statement.");
    if (statement.voided_by === member.uid && statement.void_reason === reason) return { id };
    if (statement.voided_by || statement.reconciled_at || (lock && statement.ends_on <= lock)) {
      throw new Problem(409, "This statement is closed.");
    }
    if (statement.match_revision !== body.matchRevision) {
      throw new Problem(409, "Matches changed. Reload the statement and review them again.");
    }

    const { lines } = await statementDetails(member, id, client);
    await client.query(
      `update bank_statements set voided_at=now(),voided_by=$3,void_reason=$4,voided_lines=$5
       where workspace_id=$1 and id=$2`, [workspace, id, member.uid, reason, JSON.stringify(lines)]);
    await client.query(
      `delete from statement_payout_sources p using statement_lines l
       where p.workspace_id=l.workspace_id and p.account_code=l.account_code and p.reference=l.reference
         and l.workspace_id=$1 and l.statement_id=$2`, [workspace, id]);
    await client.query("delete from statement_lines where workspace_id=$1 and statement_id=$2", [workspace, id]);
    await audit(client, member, "statement.voided", id);
    return { id };
  });
}

async function statementForReconciliation(client: PoolClient, member: Member, id: string) {
  const { rows: [statement] } = await client.query(
    `select account_code,starts_on::text,ends_on::text,opening_cents::text,closing_cents::text,
     imported_by,reconciled_by,voided_at,match_revision from bank_statements where workspace_id=$1 and id=$2`, [member.workspace_id, id]);
  if (!statement) throw new Problem(404, "Statement unavailable.");
  return statement;
}

function requireReconciliationReviewer(member: Member) {
  if (member.role !== "reviewer" && member.role !== "controller") throw new Problem(403, "A reviewer must reconcile the statement.");
}

export async function previewReconciliationReview(member: Member, input: unknown): Promise<ReconciliationReview | null> {
  requireReconciliationReviewer(member);
  const id = uuid(input);
  return transaction(async client => {
    const lock = await requireOpen(client, member);
    const statement = await statementForReconciliation(client, member, id);
    if (statement.imported_by === member.uid) throw new Problem(403, "Ask another reviewer to reconcile your statement.");
    if (!statement.reconciled_by || statement.voided_at || (lock && statement.ends_on <= lock)) return null;
    const approvedBalance = await approvedLedgerClose(client, member, id);
    if (approvedBalance === undefined) return null;
    const report = await buildReconciliationReport(client, member, id, statement);
    if (report.ledgerClose === approvedBalance) return null;
    return { report, reviewToken: reconciliationReviewToken(id, report), approvedLedgerClose: approvedBalance };
  });
}

export async function reconcile(member: Member, input: unknown, matchRevision: unknown, reviewToken?: unknown) {
  const id = uuid(input);
  requireReconciliationReviewer(member);
  return transaction(async client => {
    const lock = await requireOpen(client, member);
    const statement = await statementForReconciliation(client, member, id);
    if (reviewToken !== undefined) {
      if (!statement.reconciled_by || statement.voided_at || (lock && statement.ends_on <= lock)) {
        throw new Problem(409, "This statement is unavailable for reapproval.");
      }
      if (statement.imported_by === member.uid) throw new Problem(403, "Ask another reviewer to reconcile your statement.");
      const approvedBalance = await approvedLedgerClose(client, member, id);
      if (approvedBalance === undefined) throw new Problem(409, "No saved reconciliation is available for reapproval.");
      const report = await buildReconciliationReport(client, member, id, statement);
      if (statement.match_revision !== matchRevision || reviewToken !== reconciliationReviewToken(id, report)) {
        throw new Problem(409, "The reconciliation changed. Load the current review before approving.", "reconciliation-review-changed");
      }
      if (report.ledgerClose !== approvedBalance) {
        await saveReconciliationReport(client, member, id, report, true);
        await audit(client, member, "statement.reapproved", id);
      }
      return { id };
    }
    if (statement.reconciled_by === member.uid) return { id };
    if (statement.reconciled_by || statement.voided_at || (lock && statement.ends_on <= lock)) throw new Problem(409, "This statement is closed.");
    if (statement.imported_by === member.uid) throw new Problem(403, "Ask another reviewer to reconcile your statement.");
    if (statement.match_revision !== matchRevision) throw new Problem(409, "Matches changed. Reload the statement and review them again.");
    const prior = await client.query(
      `select closing_cents::text,reconciled_at from bank_statements
       where workspace_id=$1 and account_code=$2 and ends_on < $3 and voided_at is null order by ends_on desc limit 1`,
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
    const report = await buildReconciliationReport(client, member, id, statement);
    await saveReconciliationReport(client, member, id, report);
    await client.query("update bank_statements set reconciled_by=$3,reconciled_at=now() where workspace_id=$1 and id=$2",
      [member.workspace_id, id, member.uid]);
    await audit(client, member, "statement.reconciled", id);
    return { id };
  });
}
