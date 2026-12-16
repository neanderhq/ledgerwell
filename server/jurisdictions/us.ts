import { db } from "../db";
import { bookDate, field, Problem } from "../http";
import type { Member } from "../ledger";

export const US_SALES_TAX_REGIME = "us-sales-tax-source-v1";
export const US_SALES_TAX_ACCOUNT = "2300";

function exactCents(value: unknown, label: string) {
  const input = field(value, label, 15);
  if (!/^\d{1,12}(\.\d{1,2})?$/.test(input)) throw new Problem(400, `Enter ${label} in dollars and cents.`);
  const [whole, fractional = ""] = input.split(".");
  return BigInt(whole) * 100n + BigInt(fractional.padEnd(2, "0"));
}

export function salesTax(input: unknown, net: unknown) {
  if (input == null) return null;
  if (typeof input !== "object" || Array.isArray(input)) throw new Problem(400, "Enter valid source tax details.");
  const values = input as Record<string, unknown>;
  const jurisdiction = field(values.jurisdiction, "source jurisdiction", 80);
  const reference = field(values.reference, "tax provider reference", 100);
  const taxable = exactCents(values.taxable, "taxable amount");
  const charged = exactCents(values.charged, "tax charged");
  const netCents = exactCents(net, "invoice subtotal");
  if (taxable > netCents || charged <= 0n || taxable <= 0n || charged > taxable) {
    throw new Problem(400, "Check the source tax amount and the taxable subtotal.");
  }
  // The quoted tax is from the pilot's established system. This module does
  // not determine nexus, sourcing, exemptions, rates or filing obligations.
  return { jurisdiction, reference, taxable: String(taxable), charged: String(charged), gross: String(netCents + charged) };
}

export async function taxReport(member: Member, input: { from: unknown; through: unknown }) {
  const start = bookDate(input.from);
  const end = bookDate(input.through);
  if (start > end) throw new Problem(400, "The reporting dates are out of order.");
  const { rows } = await db().query(
    `select d.jurisdiction,d.source_reference,d.taxable_cents::text,d.amount_cents::text,
       j.book_date::text,i.reference
     from sales_tax_details d join open_items i on i.workspace_id=d.workspace_id and i.id=d.item_id
     join journals j on j.workspace_id=i.workspace_id and j.id=i.id
     where j.workspace_id=$1 and j.posted_at is not null and j.book_date between $2 and $3
     order by d.jurisdiction,j.book_date,i.reference`, [member.workspace_id,start,end]);
  const ledger = await db().query(
    `select coalesce(sum(-l.amount_cents),0)::text as movement from journal_lines l
     join journals j on j.workspace_id=l.workspace_id and j.id=l.journal_id
     where j.workspace_id=$1 and l.account_code=$2 and j.posted_at is not null and j.book_date between $3 and $4`,
    [member.workspace_id, US_SALES_TAX_ACCOUNT,start,end]);
  return {
    start,end,rows, ledgerMovement: ledger.rows[0].movement as string,
    sourceTax: String(rows.reduce((sum,item) => sum + BigInt(item.amount_cents),0n)),
  };
}

export async function vendorReport(member: Member, rawYear: unknown) {
  const year = field(rawYear, "reporting year", 4);
  if (!/^20\d{2}$/.test(year)) throw new Problem(400, "Enter a four-digit calendar year.");
  const { rows } = await db().query(
    `select i.counterparty,s.payment_method,sum(s.amount_cents)::text as paid_cents, count(distinct s.id)::int as payments
     from item_settlements s join open_items i on i.workspace_id=s.workspace_id and i.id=s.item_id
     join journals j on j.workspace_id=s.workspace_id and j.id=s.id and j.posted_at is not null
     where i.workspace_id=$1 and i.reporting_vendor and s.kind='payment' and j.book_date between $2 and $3
     group by i.counterparty,s.payment_method order by i.counterparty,s.payment_method`,
    [member.workspace_id, year + "-01-01", year + "-12-31"]);
  return { year, rows };
}
