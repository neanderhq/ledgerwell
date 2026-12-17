import type { PoolClient } from "pg";
import { db, transaction } from "./db";
import { bookDate, field, Problem, uuid } from "./http";
import { insertDraft, parseLines, requireOpen, type Member } from "./ledger";
import { openItemAging, positiveAmount, type OpenItem } from "./open-items";

async function receiptAccount(client: PoolClient, workspace: string): Promise<string> {
  const { rows: [account] } = await client.query<{ code: string }>(
    "select code from accounts where workspace_id=$1 and unapplied_receipts", [workspace]);
  if (!account) throw new Problem(409, "The unapplied receipts account is missing.");
  return account.code;
}

async function requireUnusedJournal(client: PoolClient, workspace: string, id: string) {
  const found = await client.query("select 1 from journals where workspace_id=$1 and id=$2", [workspace, id]);
  if (found.rowCount) throw new Problem(409, "That journal reference is already in use.");
}

export async function createCustomerReceipt(member: Member, body: Record<string, unknown>) {
  const id = uuid(body.id);
  const date = bookDate(body.date);
  const counterparty = field(body.counterparty, "customer", 120);
  const reference = field(body.reference, "receipt reference", 80);
  const bank = field(body.account, "cash account", 20);
  const amount = positiveAmount(body.amount);
  return transaction(async client => {
    const workspace = member.workspace_id;
    const lock = await requireOpen(client, member);
    const control = await receiptAccount(client, workspace);
    const lines = parseLines([{ account: bank, amount }, { account: control, amount: "-" + amount }]);
    const cents = lines[0].cents;
    const { rows: [prior] } = await client.query(
      "select counterparty,reference,amount_cents::text from customer_receipts where workspace_id=$1 and id=$2",
      [workspace,id]);
    const draft = { id, book_date: date, memo: `Receipt ${reference} · ${counterparty}`.slice(0, 180), lines };
    if (prior) {
      if (prior.counterparty !== counterparty || prior.reference !== reference || prior.amount_cents !== cents) {
        throw new Problem(409, "That receipt reference is already in use.");
      }
      await insertDraft(client, member, draft);
      return { id };
    }
    if (lock && date <= lock) throw new Problem(409, "This period is locked.");
    await requireUnusedJournal(client, workspace, id);
    const validBank = await client.query(
      "select 1 from accounts where workspace_id=$1 and code=$2 and kind='asset' and bank_account", [workspace,bank]);
    if (!validBank.rowCount) throw new Problem(400, "Choose a cash account for this receipt.");
    const duplicate = await client.query(
      `select 1 from customer_receipts r join journals j using (workspace_id,id)
       where r.workspace_id=$1 and r.counterparty=$2 and r.reference=$3 and j.rejected_at is null`,
      [workspace,counterparty,reference]);
    if (duplicate.rowCount) throw new Problem(409, "A receipt with this reference already exists for this customer.");
    await insertDraft(client, member, draft);
    await client.query(
      "insert into customer_receipts (workspace_id,id,counterparty,reference,amount_cents) values ($1,$2,$3,$4,$5)",
      [workspace,id,counterparty,reference,cents]);
    return { id };
  });
}

export async function allocateCustomerReceipt(member: Member, body: Record<string, unknown>) {
  const id = uuid(body.id);
  const receipt = uuid(body.receipt);
  const invoice = uuid(body.invoice);
  const date = bookDate(body.date);
  const amount = positiveAmount(body.amount);
  return transaction(async client => {
    const workspace = member.workspace_id;
    const lock = await requireOpen(client, member);
    const control = await receiptAccount(client, workspace);
    const lines = parseLines([{ account: control, amount }, { account: "1100", amount: "-" + amount }]);
    const cents = lines[0].cents;
    const { rows: [prior] } = await client.query(
      "select receipt_id,item_id,amount_cents::text from item_settlements where workspace_id=$1 and id=$2 and kind='receipt-allocation'",
      [workspace,id]);
    const { rows: [source] } = await client.query(
      `select r.counterparty,r.reference,r.amount_cents::text,j.book_date::text,
        coalesce((select sum(s.amount_cents) from item_settlements s
          join journals a using (workspace_id,id)
          where s.workspace_id=r.workspace_id and s.receipt_id=r.id and a.rejected_at is null),0)::text as applied
       from customer_receipts r join journals j using (workspace_id,id)
       where r.workspace_id=$1 and r.id=$2 and j.posted_at is not null`, [workspace,receipt]);
    const { rows: [target] } = await client.query(
      `select i.counterparty,i.reference,i.amount_cents::text,j.book_date::text,
        coalesce((select sum(s.amount_cents) from item_settlements s
          join journals a using (workspace_id,id)
          where s.workspace_id=i.workspace_id and s.item_id=i.id and a.rejected_at is null),0)::text as applied
       from open_items i join journals j using (workspace_id,id)
       where i.workspace_id=$1 and i.id=$2 and i.kind='receivable' and j.posted_at is not null`, [workspace,invoice]);
    if (!source || !target) throw new Problem(404, "Choose a posted customer receipt and invoice.");
    const draft = { id, book_date: date, memo: `Apply receipt ${source.reference} to invoice ${target.reference}`.slice(0, 180), lines };
    if (prior) {
      if (prior.receipt_id !== receipt || prior.item_id !== invoice || prior.amount_cents !== cents) {
        throw new Problem(409, "That allocation reference is already in use.");
      }
      await insertDraft(client, member, draft);
      return { id };
    }
    if (lock && date <= lock) throw new Problem(409, "This period is locked.");
    if (source.counterparty !== target.counterparty) throw new Problem(400, "Choose an invoice for the same customer.");
    if (date < source.book_date || date < target.book_date) {
      throw new Problem(400, "The allocation date cannot precede the receipt or invoice.");
    }
    if ([source,target].some(row => BigInt(cents) > BigInt(row.amount_cents) - BigInt(row.applied))) {
      throw new Problem(409, "This exceeds the receipt or invoice balance after other settlement drafts.");
    }
    await requireUnusedJournal(client, workspace, id);
    await insertDraft(client, member, draft);
    await client.query(
      `insert into item_settlements (workspace_id,id,item_id,kind,amount_cents,receipt_id)
       values ($1,$2,$3,'receipt-allocation',$4,$5)`, [workspace,id,invoice,cents,receipt]);
    return { id };
  });
}

export type ReceivablesTieOut = {
  date: string;
  items: OpenItem[];
  accounts: { code: string; name: string; balance: string; ledger: string; difference: string }[];
  receipts: { id: string; counterparty: string; reference: string; remaining: string }[];
  activity: {
    id: string; date: string; memo: string; code: string;
    expected: string; ledger: string; difference: string; hasExpected: boolean; hasPosting: boolean;
  }[];
};

export async function receivablesTieOut(member: Member, input: unknown) {
  const date = bookDate(input);
  // Aging and the ledger tie-out read one snapshot, even during a review posting.
  const { rows: [report] } = await db().query<Omit<ReceivablesTieOut, "date">>(
    `with aging as (${openItemAging}), controls as (
       select code,name,unapplied_receipts from accounts
       where workspace_id=$1 and (code='1100' or unapplied_receipts)
     ), posted as (
       select id,book_date,memo from journals
       where workspace_id=$1 and posted_at is not null and book_date<=$2
     ), invoices as (
       select i.id,i.amount_cents from open_items i join posted j using (id)
       where i.workspace_id=$1 and i.kind='receivable'
     ), receipts as (
       select r.id,r.counterparty,r.reference,r.amount_cents
       from customer_receipts r join posted j using (id) where r.workspace_id=$1
     ), settlements as (
       select s.id,s.amount_cents,s.receipt_id from item_settlements s
       join invoices i on i.id=s.item_id join posted j on j.id=s.id where s.workspace_id=$1
     ), expected as (
       select id,'1100'::text as code,amount_cents::numeric as amount from invoices
       union all select id,'1100',-sum(amount_cents) from settlements group by id
       union all select r.id,c.code,-r.amount_cents from receipts r cross join controls c where c.unapplied_receipts
       union all select s.id,c.code,sum(s.amount_cents) from settlements s join receipts r on r.id=s.receipt_id
         cross join controls c where c.unapplied_receipts group by s.id,c.code
     ), actual as (
       select l.journal_id as id,c.code,sum(l.amount_cents) as amount
       from controls c join journal_lines l on l.account_code=c.code
       join posted j on j.id=l.journal_id where l.workspace_id=$1 group by l.journal_id,c.code
     ), comparisons as (
       select id,code,e.amount as expected,a.amount as ledger from expected e full join actual a using (id,code)
     ), normalized as (
       select d.*,case when c.unapplied_receipts then -1 else 1 end as sign
       from comparisons d join controls c using (code)
     ), balances as (
       select c.code,c.name,c.unapplied_receipts,coalesce(sum(n.expected*n.sign),0) as balance,
              coalesce(sum(n.ledger*n.sign),0) as ledger
       from controls c left join normalized n using (code) group by c.code,c.name,c.unapplied_receipts
     )
     select
       coalesce((select json_agg(aging order by due_on,counterparty,reference) from aging),'[]'::json) as items,
       (select json_agg(json_build_object('code',code,'name',name,'balance',balance::text,
                 'ledger',ledger::text,'difference',(balance-ledger)::text) order by unapplied_receipts)
        from balances) as accounts,
       coalesce((select json_agg(json_build_object('id',r.id,'counterparty',r.counterparty,'reference',r.reference,
                 'remaining',(r.amount_cents-coalesce(s.applied,0))::text) order by r.counterparty,r.reference,r.id)
         from receipts r left join (select receipt_id,sum(amount_cents) as applied from settlements group by receipt_id) s
           on s.receipt_id=r.id),'[]'::json) as receipts,
       coalesce((select json_agg(json_build_object('id',j.id,'date',j.book_date::text,'memo',j.memo,'code',n.code,
                 'expected',(coalesce(n.expected,0)*n.sign)::text,'ledger',(coalesce(n.ledger,0)*n.sign)::text,
                 'difference',((coalesce(n.expected,0)-coalesce(n.ledger,0))*n.sign)::text,
                 'hasExpected',n.expected is not null,'hasPosting',n.ledger is not null)
                 order by j.book_date desc,j.id,n.code)
         from normalized n join posted j using (id)),'[]'::json) as activity`, [member.workspace_id,date,"receivable"]);
  if (report.accounts?.length !== 2) throw new Problem(409, "A receivables control account is missing.");
  return { date, ...report };
}
