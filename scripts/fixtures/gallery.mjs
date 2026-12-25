export const galleryPaths = ["cover.png", "bank-statements.png", "financial-statements.png"]
  .map(name => ".neander/screenshots/" + name);
export const reportPeriod = { from: "2026-09-01", through: "2026-10-31" };
export const workspace = "Fictional Elm Works";

const accounts = [
  { code: "1000", name: "Operating cash", kind: "asset", bank_account: true },
  { code: "1100", name: "Accounts receivable", kind: "asset", bank_account: false },
  { code: "4000", name: "Service revenue", kind: "revenue", bank_account: false },
  { code: "6100", name: "Studio rent", kind: "expense", bank_account: false },
  { code: "6200", name: "Software subscriptions", kind: "expense", bank_account: false },
  { code: "6300", name: "Bank fees", kind: "expense", bank_account: false },
];
const fixtureId = number => "00000000-0000-4000-8000-" + String(number).padStart(12, "0");
const controller = fixtureId(1);
const preparer = fixtureId(2);

function posted(number, bookDate, memo, debit, credit, cents) {
  return {
    id: fixtureId(number), book_date: bookDate, memo, created_by: preparer,
    posted_at: bookDate + "T12:00:00Z", rejected_at: null, batch_id: null, revision: "1",
    standalone: true, is_invoice: false, tax_bearing: false,
    lines: [{ account: debit, cents: String(cents) }, { account: credit, cents: String(-cents) }],
  };
}

export const journals = [
  posted(16, "2026-10-31", "October bank fees", "6300", "1000", 3500),
  posted(15, "2026-10-22", "Payment for FIC-104", "1000", "1100", 120000),
  posted(14, "2026-10-16", "Design software subscription", "6200", "1000", 26000),
  posted(13, "2026-10-05", "Invoice FIC-104 · Willow Workshop", "1100", "4000", 180000),
  posted(12, "2026-09-21", "Payment for FIC-101", "1000", "1100", 150000),
  posted(11, "2026-09-08", "Studio rent", "6100", "1000", 48000),
  posted(10, "2026-09-03", "Invoice FIC-101 · Juniper Studio", "1100", "4000", 240000),
];

function accountBalance(code, through = reportPeriod.through) {
  return journals.filter(journal => journal.book_date <= through)
    .flatMap(journal => journal.lines)
    .filter(line => line.account === code)
    .reduce((sum, line) => sum + Number(line.cents), 0);
}

function statement(number, startsOn, endsOn, previousClose) {
  return {
    id: fixtureId(number), name: accounts[0].name, starts_on: startsOn, ends_on: endsOn,
    unmatched: 0, opening_cents: String(previousClose ? accountBalance("1000", previousClose) : 0),
    closing_cents: String(accountBalance("1000", endsOn)),
    imported_by: preparer, reconciled_at: endsOn + "T13:00:00Z",
  };
}

export const statements = [
  statement(21, "2026-10-01", reportPeriod.through, "2026-09-30"),
  statement(20, reportPeriod.from, "2026-09-30"),
];

const assets = accounts.filter(account => account.kind === "asset");
const asReportRow = ({ code, name, kind }, cents) => ({ code, name, kind, cents: String(cents) });
const profitLoss = accounts.filter(account => account.kind !== "asset")
  .map(account => asReportRow(account, accountBalance(account.code) * (account.kind === "revenue" ? -1 : 1)));
const netIncome = profitLoss.reduce((sum, row) => sum + Number(row.cents) * (row.kind === "revenue" ? 1 : -1), 0);
const financialReport = {
  start: reportPeriod.from, end: reportPeriod.through, department: null,
  profitLoss, netIncome: String(netIncome),
  balanceSheet: [...assets.map(account => asReportRow(account, accountBalance(account.code))),
    asReportRow({ code: "", name: "Current earnings", kind: "equity" }, netIncome)],
  totalAssets: String(assets.reduce((sum, account) => sum + accountBalance(account.code), 0)),
  totalLiabilitiesAndEquity: String(netIncome),
};

const responses = new Map([
  ["setup-status", { setupRequired: false }],
  ["workspace", { name: workspace, uid: controller, email: "controller@ledgerwell.example",
    role: "controller", locked_through: reportPeriod.through, department_code: null, department_name: null }],
  ["accounts", accounts],
  ["journals", journals],
  ["team", []],
  ["statements", statements],
  ["journal-batches", []],
  ["departments", []],
  ["store-locations", []],
  ["suppliers", []],
  ["financial-statements?" + new URLSearchParams(reportPeriod), financialReport],
]);

// The gallery supplies read-only JSON to its isolated browser context.
export function galleryResponse(method, url) {
  if (method !== "GET" || !url.pathname.startsWith("/api/ledger/")) return undefined;
  return responses.get(url.pathname.slice("/api/ledger/".length) + url.search);
}
