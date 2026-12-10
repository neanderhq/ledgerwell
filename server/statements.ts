import { db } from "./db";
import { bookDate, Problem } from "./http";
import type { Member } from "./ledger";

type AccountBalance = { code: string; name: string; kind: string; cumulative: string; movement: string };

export async function financialStatements(member: Member, from: unknown, through: unknown) {
  const start = bookDate(from);
  const end = bookDate(through);
  if (start > end) throw new Problem(400, "The end date must be on or after the start date.");
  const { rows } = await db().query<AccountBalance>(
    `select a.code,a.name,a.kind,
       coalesce(sum(l.amount_cents) filter(where j.id is not null),0)::text as cumulative,
       coalesce(sum(l.amount_cents) filter(where j.book_date >= $2),0)::text as movement
     from accounts a
     left join journal_lines l on l.workspace_id=a.workspace_id and l.account_code=a.code
     left join journals j on j.workspace_id=l.workspace_id and j.id=l.journal_id and j.posted_at is not null and j.book_date <= $3
     where a.workspace_id=$1 group by a.code,a.name,a.kind order by a.code`, [member.workspace_id, start, end]);
  const operating = rows.filter(row => row.kind === "income" || row.kind === "expense");
  const financialPosition = rows.filter(row => !operating.includes(row));
  const profitLoss = operating.map(row => ({
    code: row.code, name: row.name, kind: row.kind,
    cents: String((row.kind === "income" ? -1n : 1n) * BigInt(row.movement)),
  }));
  const balanceSheet = financialPosition.map(row => ({
    code: row.code, name: row.name, kind: row.kind,
    cents: String((row.kind === "asset" ? 1n : -1n) * BigInt(row.cumulative)),
  }));
  balanceSheet.push({
    code: "", name: "Cumulative earnings", kind: "equity",
    cents: String(operating.reduce((total, row) => total - BigInt(row.cumulative), 0n)),
  });
  const netIncome = operating.reduce((total, row) => total - BigInt(row.movement), 0n);
  const totalAssets = balanceSheet.filter(row => row.kind === "asset").reduce((total, row) => total + BigInt(row.cents), 0n);
  const totalLiabilitiesAndEquity = balanceSheet.filter(row => row.kind !== "asset").reduce((total, row) => total + BigInt(row.cents), 0n);
  if (totalAssets !== totalLiabilitiesAndEquity) throw new Problem(409, "The balance sheet does not balance.");
  return {
    profitLoss, balanceSheet, start, end,
    netIncome: String(netIncome), totalAssets: String(totalAssets), totalLiabilitiesAndEquity: String(totalLiabilitiesAndEquity),
  };
}
