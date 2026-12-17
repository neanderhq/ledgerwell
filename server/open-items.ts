import { salesTax, US_SALES_TAX_ACCOUNT, US_SALES_TAX_REGIME } from "./jurisdictions/us";
import { db, transaction } from "./db";
import { bookDate, field, Problem, uuid } from "./http";
import { insertDraft, parseLines, requireOpen, type Member } from "./ledger";

export function positiveAmount(input: unknown) {
  const amount = field(input, "amount", 15);
  if (!/^\d{1,12}(\.\d{1,2})?$/.test(amount) || !/[1-9]/.test(amount)) {
    throw new Problem(400, "Enter a positive amount in dollars and cents.");
  }
  return amount;
}

export async function createOpenItem(member: Member, body: Record<string, unknown>) {
  const id = uuid(body.id);
  const date = bookDate(body.date);
  const due = bookDate(body.due);
  if (due < date) throw new Problem(400, "The due date must be on or after the document date.");
  const counterparty = field(body.counterparty, "counterparty", 120);
  const reference = field(body.reference, "reference", 80);
  const account = field(body.account, "account", 20);
  const amount = positiveAmount(body.amount);
  const kind = body.kind;
  if (kind !== "receivable" && kind !== "payable") throw new Problem(400, "Choose an invoice or bill.");
  const receivable = kind === "receivable";
  const vendor = kind === "payable" && body.reportingVendor === true;
  if (!receivable && body.tax != null) throw new Problem(400, "Use an invoice for source sales tax.");
  const tax = salesTax(body.tax, amount);
  const department = body.department || null;
  const control = receivable ? "1100" : "2000";
  const lines = parseLines([
    { account: control, amount: receivable ? amount : "-" + amount },
    { account, amount: receivable ? "-" + amount : amount, department },
  ]);
  if (tax) {
    lines[0].cents = tax.gross;
    lines.push({ account: US_SALES_TAX_ACCOUNT, cents: "-" + tax.charged, department: null });
  }
  return transaction(async client => {
    await requireOpen(client, member, date);
    const valid = await client.query(
      `select 1 from accounts where workspace_id=$1 and code=$2 and kind=$3 and not bank_account`,
      [member.workspace_id, account, receivable ? "income" : "expense"]);
    if (!valid.rowCount) throw new Problem(400, "Choose a matching income or expense account.");
    const existing = await client.query(
      `select id,due_on::text,amount_cents::text,reporting_vendor from open_items where workspace_id=$1
       and (id=$2 or (kind=$3 and counterparty=$4 and reference=$5))`,
      [member.workspace_id, id, kind, counterparty, reference]);
    const cents = String(BigInt(lines[0].cents) * (receivable ? 1n : -1n));
    if (existing.rows.some(row => row.id !== id || row.due_on !== due || row.amount_cents !== cents || row.reporting_vendor !== vendor)) {
      throw new Problem(409, "An item with this reference already exists.");
    }
    const memo = `${receivable ? "Invoice" : "Bill"} ${reference} · ${counterparty}`.slice(0, 180);
    await insertDraft(client, member, { id, book_date: date, memo, lines });
    if (!existing.rowCount) {
      await client.query(
        "insert into open_items (workspace_id,id,kind,counterparty,reference,due_on,amount_cents,reporting_vendor) values ($1,$2,$3,$4,$5,$6,$7,$8)",
        [member.workspace_id, id, kind, counterparty, reference, due, cents, vendor]);
      if (tax) {
        const copy = await client.query("select 1 from sales_tax_details where workspace_id=$1 and source_reference=$2",
          [member.workspace_id,tax.reference]);
        if (copy.rowCount) throw new Problem(409, "The tax provider reference is already in use.");
        await client.query("insert into sales_tax_details values ($1,$2,$3,$4,$5,$6,$7)",
          [member.workspace_id,id,US_SALES_TAX_REGIME,tax.jurisdiction,tax.reference,tax.taxable,tax.charged]);
      }
    } else if (tax) {
      const prior = await client.query(
        "select 1 from sales_tax_details where workspace_id=$1 and item_id=$2 and jurisdiction=$3 and source_reference=$4 and taxable_cents=$5 and amount_cents=$6",
        [member.workspace_id,id,tax.jurisdiction,tax.reference,tax.taxable,tax.charged]);
      if (!prior.rowCount) throw new Problem(409, "The original tax details differ.");
    }
    return { id };
  });
}

export async function recordSettlement(member: Member, body: Record<string, unknown>) {
  const id = uuid(body.id);
  const item = uuid(body.item);
  const account = field(body.account, "account", 20);
  const date = bookDate(body.date);
  const amount = positiveAmount(body.amount);
  const kind = body.kind;
  const method = kind === "payment" && typeof body.method === "string" && body.method ? body.method : null;
  if (method && !["ach","check","card","third-party","other"].includes(method)) throw new Problem(400, "Choose a payment method.");
  if (kind !== "payment" && kind !== "credit") throw new Problem(400, "Choose a payment or credit.");
  return transaction(async client => {
    await requireOpen(client, member, date);
    const found = await client.query(
      `select i.kind,i.reference,i.reporting_vendor,i.amount_cents::text,j.book_date::text,
        coalesce(sum(s.amount_cents) filter (where s.id<>$3 and draft.rejected_at is null),0)::text as applied
       from open_items i join journals j on j.workspace_id=i.workspace_id and j.id=i.id and j.posted_at is not null
       left join item_settlements s on s.workspace_id=i.workspace_id and s.item_id=i.id
       left join journals draft on draft.workspace_id=s.workspace_id and draft.id=s.id
       where i.workspace_id=$1 and i.id=$2 group by i.workspace_id,i.id,j.book_date`, [member.workspace_id, item, id]);
    const open = found.rows[0];
    if (!open) throw new Problem(404, "Posted item unavailable.");
    if (date < open.book_date) throw new Problem(400, "The settlement date cannot precede the document.");
    const receivable = open.kind === "receivable";
    if (kind === "credit" && (await client.query("select 1 from sales_tax_details where workspace_id=$1 and item_id=$2", [member.workspace_id,item])).rowCount) {
      throw new Problem(409, "Use the billing provider to correct a tax-bearing invoice. Tax credits must preserve the provider's tax details.");
    }
    if (open.reporting_vendor && kind === "payment" && !method) {
      throw new Problem(400, "Specify a payment method for contractor reporting.");
    }
    const valid = await client.query(
      `select bank_account,kind from accounts where workspace_id=$1 and code=$2`,
      [member.workspace_id, account]);
    if (kind === "payment" ? !valid.rows[0]?.bank_account : valid.rows[0]?.kind !== (receivable ? "income" : "expense")) {
      throw new Problem(400, "Choose the appropriate account for this settlement.");
    }
    const originalDepartment = kind === "credit" ? (await client.query(
      "select department_code from journal_lines where workspace_id=$1 and journal_id=$2 and line_no=2", [member.workspace_id,item])).rows[0]?.department_code : null;
    const lines = parseLines([
      { account: receivable ? "1100" : "2000", amount: receivable ? "-" + amount : amount },
      { account, amount: receivable ? amount : "-" + amount, department: originalDepartment },
    ]);
    const cents = BigInt(lines[0].cents) * (receivable ? -1n : 1n);
    if (cents > BigInt(open.amount_cents) - BigInt(open.applied)) {
      throw new Problem(409, "This exceeds the balance after other settlement drafts.");
    }
    const existing = await client.query(
      "select item_id,kind,amount_cents::text,payment_method from item_settlements where workspace_id=$1 and id=$2",
      [member.workspace_id, id]);
    if (existing.rows.some(row => row.item_id !== item || row.kind !== kind || row.amount_cents !== String(cents) || row.payment_method !== method)) {
      throw new Problem(409, "That settlement reference is already in use.");
    }
    await insertDraft(client, member, { id, book_date: date, memo: `${kind === "payment" ? "Payment" : "Credit"} for ${open.reference}`, lines });
    if (!existing.rowCount) {
      await client.query("insert into item_settlements (workspace_id,id,item_id,kind,amount_cents,payment_method) values ($1,$2,$3,$4,$5,$6)", [member.workspace_id, id, item, kind, String(cents), method]);
    }
    return { id };
  });
}

export async function recordAchBatch(member: Member, body: Record<string, unknown>) {
  const id = uuid(body.id);
  const account = field(body.account, "account", 20);
  const date = bookDate(body.date);
  if (!Array.isArray(body.allocations) || body.allocations.length < 2 || body.allocations.length > 20) {
    throw new Problem(400, "Allocate the ACH payment to 2–20 posted items.");
  }
  const allocations = body.allocations.map((allocation: unknown) => {
    if (!allocation || typeof allocation !== "object" || Array.isArray(allocation)) throw new Problem(400, "Choose valid allocations.");
    const { item, amount } = allocation as Record<string, unknown>;
    const [whole, fraction = ""] = positiveAmount(amount).split(".");
    return { itemId: uuid(item), cents: BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0")) };
  }).sort((a, b) => a.itemId.localeCompare(b.itemId));
  if (new Set(allocations.map(row => row.itemId)).size !== allocations.length) {
    throw new Problem(400, "Choose each invoice or bill only once.");
  }
  return transaction(async client => {
    await requireOpen(client, member, date);
    const bank = await client.query(
      "select 1 from accounts where workspace_id=$1 and code=$2 and kind='asset' and bank_account",
      [member.workspace_id, account]);
    if (!bank.rowCount) throw new Problem(400, "Choose a cash account for the ACH payment.");
    const { rows: items } = await client.query(
      `select i.id, i.kind, i.counterparty, i.amount_cents::text, j.book_date::text,
         coalesce(sum(s.amount_cents) filter (where s.id<>$3 and draft.rejected_at is null),0)::text as applied
       from open_items i join journals j on j.workspace_id=i.workspace_id and j.id=i.id and j.posted_at is not null
       left join item_settlements s on s.workspace_id=i.workspace_id and s.item_id=i.id
       left join journals draft on draft.workspace_id=s.workspace_id and draft.id=s.id
       where i.workspace_id=$1 and i.id=any($2::uuid[]) group by i.workspace_id,i.id,j.book_date`,
      [member.workspace_id, allocations.map(row => row.itemId), id]);
    if (items.length !== allocations.length) throw new Problem(404, "A posted invoice or bill is unavailable.");
    const { kind, counterparty } = items[0];
    if (items.some(item => item.kind !== kind || item.counterparty !== counterparty)) {
      throw new Problem(400, "Choose invoices for one customer or bills for one supplier.");
    }
    const byId = new Map(items.map(item => [item.id, item]));
    for (const { itemId, cents } of allocations) {
      const item = byId.get(itemId)!;
      if (date < item.book_date) throw new Problem(400, "The ACH date cannot precede a selected document.");
      if (cents > BigInt(item.amount_cents) - BigInt(item.applied)) {
        throw new Problem(409, "An allocation exceeds the balance after other settlement drafts.");
      }
    }
    const existing = await client.query(
      "select item_id,kind,amount_cents::text,payment_method from item_settlements where workspace_id=$1 and id=$2 order by item_id",
      [member.workspace_id, id]);
    if (existing.rowCount && (existing.rowCount !== allocations.length || existing.rows.some((row, index) =>
      row.item_id !== allocations[index].itemId || row.kind !== "payment" ||
      row.amount_cents !== String(allocations[index].cents) || row.payment_method !== "ach"))) {
      throw new Problem(409, "That ACH reference is already in use.");
    }
    const receivable = kind === "receivable";
    const total = allocations.reduce((sum, allocation) => sum + allocation.cents, 0n);
    const lines = [
      { account, cents: String(receivable ? total : -total), department: null },
      ...allocations.map(({ cents }) => ({ account: receivable ? "1100" : "2000",
        cents: String(receivable ? -cents : cents), department: null })),
    ];
    if (total > 99_999_999_999_999n) throw new Problem(400, "The ACH total exceeds the supported amount.");
    const memo = `Batch ACH ${receivable ? "receipt" : "payment"} · ${counterparty}`.slice(0, 180);
    await insertDraft(client, member, { id, book_date: date, memo, lines });
    if (!existing.rowCount) {
      await client.query(
        `insert into item_settlements (workspace_id,id,item_id,kind,amount_cents,payment_method)
         select $1,$2,item,'payment',amount,'ach' from unnest($3::uuid[],$4::bigint[]) allocation(item,amount)`,
        [member.workspace_id, id, allocations.map(row => row.itemId), allocations.map(row => String(row.cents))]);
    }
    return { id };
  });
}

export type OpenItem = {
  id: string; kind: "receivable" | "payable"; counterparty: string; reference: string;
  due_on: string; amount_cents: string; outstanding_cents: string; days_to_due: number; posted: boolean; reporting_vendor: boolean;
};

export const openItemAging = `select i.id,i.kind,i.counterparty,i.reference,i.reporting_vendor,i.due_on::text,i.amount_cents::text,
       (i.amount_cents - coalesce(sum(s.amount_cents) filter(where settled.id is not null),0))::text as outstanding_cents,
       i.due_on-$2::date as days_to_due,
       j.posted_at is not null as posted
     from open_items i
     join journals j on j.workspace_id=i.workspace_id and j.id=i.id
     left join item_settlements s on s.workspace_id=i.workspace_id and s.item_id=i.id
     left join journals settled on settled.workspace_id=s.workspace_id and settled.id=s.id and settled.posted_at is not null and settled.book_date<=$2
     where i.workspace_id=$1 and j.book_date<=$2 and ($3::text is null or i.kind=$3)
     group by i.workspace_id,i.id,j.posted_at`;

export async function listOpenItems(member: Member, input: unknown) {
  const date = bookDate(input);
  const { rows } = await db().query<OpenItem>(
    `${openItemAging} order by i.due_on,i.counterparty,i.reference`, [member.workspace_id,date,null]);
  return rows;
}
