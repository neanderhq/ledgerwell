import { salesTax, US_SALES_TAX_ACCOUNT, US_SALES_TAX_REGIME } from "./jurisdictions/us";
import { db, transaction } from "./db";
import { bookDate, field, Problem, uuid } from "./http";
import { insertDraft, parseLines, requireOpen, type Member } from "./ledger";

function positiveAmount(input: unknown) {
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
        coalesce(sum(s.amount_cents) filter (where s.id<>$3),0)::text as applied
       from open_items i join journals j on j.workspace_id=i.workspace_id and j.id=i.id and j.posted_at is not null
       left join item_settlements s on s.workspace_id=i.workspace_id and s.item_id=i.id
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
    if (existing.rows[0] && (existing.rows[0].item_id !== item || existing.rows[0].kind !== kind || existing.rows[0].amount_cents !== String(cents) || existing.rows[0].payment_method !== method)) {
      throw new Problem(409, "That settlement reference is already in use.");
    }
    await insertDraft(client, member, { id, book_date: date, memo: `${kind === "payment" ? "Payment" : "Credit"} for ${open.reference}`, lines });
    if (!existing.rowCount) {
      await client.query("insert into item_settlements values ($1,$2,$3,$4,$5,$6)", [member.workspace_id, id, item, kind, String(cents), method]);
    }
    return { id };
  });
}

export async function listOpenItems(member: Member, input: unknown) {
  const date = bookDate(input);
  const { rows } = await db().query(
    `select i.id,i.kind,i.counterparty,i.reference,i.reporting_vendor,i.due_on::text,i.amount_cents::text,
       (i.amount_cents - coalesce(sum(s.amount_cents) filter(where settled.id is not null),0))::text as outstanding_cents,
       i.due_on-$2::date as days_to_due,
       j.posted_at is not null as posted
     from open_items i
     join journals j on j.workspace_id=i.workspace_id and j.id=i.id
     left join item_settlements s on s.workspace_id=i.workspace_id and s.item_id=i.id
     left join journals settled on settled.workspace_id=s.workspace_id and settled.id=s.id and settled.posted_at is not null and settled.book_date<=$2
     where i.workspace_id=$1 and j.book_date<=$2 group by i.workspace_id,i.id,j.posted_at
     order by i.due_on,i.counterparty,i.reference`, [member.workspace_id, date]);
  return rows;
}
