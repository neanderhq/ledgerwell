import { createHash, randomUUID } from "node:crypto";
import { csvRows } from "./csv";
import { db, transaction } from "./db";
import { bookDate, field, Problem, uuid } from "./http";
import { audit, parseLines, requireOpen, type Member } from "./ledger";

function sourceId(workspace: string, source: string, reference: string) {
  const bytes = createHash("sha256").update(JSON.stringify([workspace, source, reference])).digest();
  bytes[6] = (bytes[6] & 15) | 128;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = bytes.subarray(0, 16).toString("hex");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

export async function importBatch(member: Member, body: Record<string, unknown>) {
  const id = uuid(body.id);
  const source = field(body.source, "source", 70).toLowerCase();
  const csv = field(body.csv, "journal CSV", 240000);
  const [header, ...rows] = csvRows(csv);
  const format = header?.join(",");
  const hasDepartments = format === "reference,date,memo,account,amount,department";
  if ((!hasDepartments && format !== "reference,date,memo,account,amount") || rows.length === 0 || rows.length > 2500) {
    throw new Problem(400, "Use the required five columns and 1 to 2,500 journal lines.");
  }
  const raw = new Map<string, { date: string; memo: string; lines: { account: string; amount: string; department: string | null }[] }>();
  rows.forEach((row, index) => {
    if (row.length !== (hasDepartments ? 6 : 5)) throw new Problem(400, `Check the columns on row ${index + 2}.`);
    const reference = field(row[0], "source reference", 100);
    const date = bookDate(row[1]);
    const memo = field(row[2], "memo", 180);
    const account = field(row[3], "account", 20);
    if (["1100", "2000"].includes(account)) throw new Problem(400, "Use the receivable or payable workflow for control accounts.");
    const prior = raw.get(reference);
    if (prior && (prior.date !== date || prior.memo !== memo)) {
      throw new Problem(400, `Use one date and memo per journal reference. Check row ${index + 2}.`);
    }
    const entry = prior ?? { date, memo, lines: [] };
    entry.lines.push({ account, amount: row[4], department: hasDepartments && row[5] ? row[5] : null });
    raw.set(reference, entry);
  });
  if (raw.size > 500) throw new Problem(400, "Import at most 500 journals per batch.");
  const sourceEntries = [...raw].map(([reference, entry]) => ({
    id: sourceId(member.workspace_id, source, reference), book_date: entry.date, memo: entry.memo, lines: parseLines(entry.lines),
  }));
  const hash = createHash("sha256").update(JSON.stringify(sourceEntries)).digest("hex");
  return transaction(async client => {
    const lock = await requireOpen(client, member);
    const exists = await client.query(
      `select id,source,file_hash,rejected_at from journal_batches where workspace_id=$1
        and (id=$2 or (source=$3 and file_hash=$4 and rejected_at is null))`,
      [member.workspace_id, id, source, hash]);
    if (exists.rows.some(row => row.id === id && row.rejected_at)) throw new Problem(409, "This batch has been rejected.");
    const duplicate = exists.rows.find(row => row.source === source && row.file_hash === hash && !row.rejected_at);
    if (duplicate) return { id: duplicate.id };
    if (exists.rowCount) throw new Problem(409, "This batch reference is already in use.");
    if (lock && sourceEntries.some(entry => entry.book_date <= lock)) throw new Problem(409, "The batch contains a locked period.");
    const existing = await client.query(
      `select 1 from journal_batch_items i join journal_batches b on (b.workspace_id,b.id)=(i.workspace_id,i.batch_id)
       where i.workspace_id=$1 and coalesce(i.source_journal_id,i.journal_id)=any($2) and b.rejected_at is null limit 1`,
      [member.workspace_id, sourceEntries.map(entry => entry.id)]);
    if (existing.rowCount) throw new Problem(409, "The batch includes a journal already imported from this source.");
    const entries = sourceEntries.map(entry => ({ ...entry, source_journal_id: entry.id, id: randomUUID() }));
    const codes = [...new Set(entries.flatMap(entry => entry.lines.map(line => line.account)))];
    const departments = [...new Set(entries.flatMap(entry => entry.lines.flatMap(line => line.department ? [line.department] : [])))];
    const accounts = await client.query("select code from accounts where workspace_id=$1 and code=any($2)", [member.workspace_id,codes]);
    const validDepartments = await client.query("select code from departments where workspace_id=$1 and code=any($2)", [member.workspace_id,departments]);
    if (accounts.rowCount !== codes.length || validDepartments.rowCount !== departments.length) {
      throw new Problem(400, "The batch references an unknown account or department.");
    }
    await client.query("insert into journal_batches (workspace_id,id,source,file_hash,created_by) values ($1,$2,$3,$4,$5)",
      [member.workspace_id,id,source,hash,member.uid]);
    await client.query(
      `insert into journals (workspace_id,id,book_date,memo,created_by)
       select $1,entry.id,entry.book_date,entry.memo,$2
       from jsonb_to_recordset($3) as entry(id uuid,book_date date,memo text)`,
      [member.workspace_id,member.uid,JSON.stringify(entries)]);
    await client.query(
      `insert into journal_lines (workspace_id,journal_id,line_no,account_code,amount_cents,department_code)
       select $1,entry.id,line.ordinality,line.data->>'account',(line.data->>'cents')::bigint,line.data->>'department'
       from jsonb_to_recordset($2) as entry(id uuid,lines jsonb)
       cross join lateral jsonb_array_elements(entry.lines) with ordinality as line(data,ordinality)`,
      [member.workspace_id,JSON.stringify(entries)]);
    await client.query(
      `insert into journal_batch_items (workspace_id,batch_id,journal_id,source_journal_id)
       select $1,$2,entry.id,entry.source_journal_id
       from jsonb_to_recordset($3) as entry(id uuid,source_journal_id uuid)`,
      [member.workspace_id,id,JSON.stringify(entries)]);
    await audit(client, member, "journal_batch.imported", id);
    return { id };
  });
}

export async function listBatches(member: Member) {
  const { rows } = await db().query(
    `select b.id,b.source,b.created_by,b.created_at,b.posted_at,b.rejected_at,
       count(i.journal_id)::int as journals, min(j.book_date)::text as first_date,max(j.book_date)::text as last_date
     from journal_batches b join journal_batch_items i on i.workspace_id=b.workspace_id and i.batch_id=b.id
     join journals j on j.workspace_id=i.workspace_id and j.id=i.journal_id
     where b.workspace_id=$1 group by b.workspace_id,b.id order by b.created_at desc,b.id`, [member.workspace_id]);
  return rows;
}

export async function postBatch(member: Member, input: unknown) {
  if (member.role === "preparer") throw new Problem(403, "A reviewer must post the batch.");
  const id = uuid(input);
  return transaction(async client => {
    const lock = await requireOpen(client, member);
    const result = await client.query("select created_by,posted_by,rejected_at from journal_batches where workspace_id=$1 and id=$2",
      [member.workspace_id, id]);
    const batch = result.rows[0];
    if (!batch) throw new Problem(404, "Batch unavailable.");
    if (batch.rejected_at) throw new Problem(409, "This batch has been rejected.");
    if (batch.posted_by === member.uid) return { id };
    if (batch.posted_by) throw new Problem(409, "This batch was already posted.");
    if (batch.created_by === member.uid) throw new Problem(403, "Ask another reviewer to post your batch.");
    const validation = await client.query(
      `select j.id,j.book_date::text,j.posted_at,j.rejected_at,count(l.line_no)::int as line_count,coalesce(sum(l.amount_cents),0)::text as net
       from journal_batch_items i join journals j on j.workspace_id=i.workspace_id and j.id=i.journal_id
       left join journal_lines l on l.workspace_id=j.workspace_id and l.journal_id=j.id
       where i.workspace_id=$1 and i.batch_id=$2 group by j.workspace_id,j.id`, [member.workspace_id,id]);
    if (validation.rows.some(row => row.rejected_at)) throw new Problem(409, "The batch contains a rejected journal.");
    if (!validation.rowCount || validation.rows.some(row => row.posted_at || row.line_count < 2 || row.net !== "0" || (lock && row.book_date <= lock))) {
      throw new Problem(409, "Every journal in the batch must be balanced, unposted and in an open period.");
    }
    await client.query(
      `update journals j set posted_by=$3,posted_at=now()
       from journal_batch_items i where j.workspace_id=i.workspace_id and j.id=i.journal_id and i.workspace_id=$1 and i.batch_id=$2`,
      [member.workspace_id,id,member.uid]);
    await client.query("update journal_batches set posted_by=$3,posted_at=now() where workspace_id=$1 and id=$2",
      [member.workspace_id,id,member.uid]);
    await audit(client, member, "journal_batch.posted", id);
    return { id };
  });
}

export async function rejectBatch(member: Member, input: unknown) {
  if (member.role !== "reviewer" && member.role !== "controller") {
    throw new Problem(403, "A reviewer must reject the batch.");
  }
  const id = uuid(input);
  return transaction(async client => {
    const lock = await requireOpen(client, member);
    const { rows: [batch] } = await client.query(
      "select created_by,posted_at,rejected_at from journal_batches where workspace_id=$1 and id=$2",
      [member.workspace_id, id]);
    if (!batch) throw new Problem(404, "Batch unavailable.");
    if (batch.created_by === member.uid) throw new Problem(403, "Ask another reviewer to reject your batch.");
    if (batch.rejected_at) return { id };
    if (batch.posted_at) throw new Problem(409, "This batch was already posted.");
    const journals = await client.query(
      `select j.book_date::text,j.posted_at,j.rejected_at
       from journal_batch_items i join journals j on (j.workspace_id,j.id)=(i.workspace_id,i.journal_id)
       where i.workspace_id=$1 and i.batch_id=$2`, [member.workspace_id, id]);
    if (!journals.rowCount || journals.rows.some(row => row.posted_at || row.rejected_at || (lock && row.book_date <= lock))) {
      throw new Problem(409, "Every journal in the batch must be pending and in an open period.");
    }
    await client.query(
      `update journals j set rejected_at=now() from journal_batch_items i
       where (j.workspace_id,j.id)=(i.workspace_id,i.journal_id) and i.workspace_id=$1 and i.batch_id=$2`,
      [member.workspace_id, id]);
    await client.query("update journal_batches set rejected_at=now() where workspace_id=$1 and id=$2", [member.workspace_id, id]);
    await audit(client, member, "journal_batch.rejected", id);
    return { id };
  });
}

export async function batchDetail(member: Member, input: unknown) {
  const id = uuid(input);
  const { rows } = await db().query(
    `select j.id,j.memo,j.book_date::text,
       json_agg(json_build_object('account',l.account_code,'name',a.name,'cents',l.amount_cents::text,'department',l.department_code) order by l.line_no) as lines
     from journal_batch_items i
     join journals j on j.workspace_id=i.workspace_id and j.id=i.journal_id
     join journal_lines l on l.workspace_id=j.workspace_id and l.journal_id=j.id
     join accounts a on a.workspace_id=l.workspace_id and a.code=l.account_code
     where i.workspace_id=$1 and i.batch_id=$2
     group by j.workspace_id,j.id order by j.book_date,j.id`, [member.workspace_id,id]);
  if (!rows.length) throw new Problem(404, "Batch unavailable.");
  return rows;
}
