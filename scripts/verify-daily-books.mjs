import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { chromium, expect } from "@playwright/test";

const origin = process.env.LEDGERWELL_TEST_ORIGIN;
const emulator = process.env.FIREBASE_AUTH_EMULATOR_HOST;
const project = process.env.NEANDER_AUTH_PROJECT_ID;
const tenant = process.env.NEANDER_AUTH_TENANT_ID;
assert.ok(origin && /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin)
  && /^127\.0\.0\.1:\d+$/.test(emulator ?? "") && project && tenant, "Use a fresh local workspace and identity emulator.");

const suffix = randomUUID();
const roles = ["controller","preparer","reviewer"].map(role => ({
  role, email: `${role}-${suffix}@ledgerwell.example`,
}));
const [controller, preparer, reviewer] = roles;
controller.email = process.env.LEDGERWELL_TEST_EMAIL ?? "publisher@ledgerwell.example";

async function call(action, { actor, data, status = 200 } = {}) {
  const response = await fetch(origin + "/api/ledger/" + action, {
    method: data ? "POST" : "GET",
    headers: { ...(data ? { origin, "content-type": "application/json" } : {}), ...(actor?.cookie ? { cookie: actor.cookie } : {}) },
    body: data ? JSON.stringify(data) : undefined,
    signal: AbortSignal.timeout(10000),
  });
  const value = await response.json();
  assert.equal(response.status, status, `${action}: ${value.message ?? ""}`);
  const session = response.headers.getSetCookie().find(value => value.startsWith("ledgerwell_session="))?.split(";")[0];
  if (["setup", "redeem-sign-in-link"].includes(action) && response.ok) {
    assert.ok(actor && session, "Expected a session after verified redemption");
    actor.cookie = session;
  } else {
    assert.equal(session, undefined, "This request must not issue a session");
  }
  return value;
}

async function emailCode(email) {
  const mailbox = await fetch(
    `http://${emulator}/emulator/v1/projects/${encodeURIComponent(project)}/tenants/${encodeURIComponent(tenant)}/oobCodes`,
    { signal: AbortSignal.timeout(5000) },
  );
  assert.equal(mailbox.status, 200);
  const { oobCodes } = await mailbox.json();
  const code = oobCodes.findLast(message => message.email === email && message.requestType === "EMAIL_SIGNIN")?.oobCode;
  assert.ok(code, "Expected a sign-in email for the intended recipient");
  return code;
}

async function invite(actor, department) {
  const result = await call("member", {
    actor: controller, data: { email: actor.email, role: actor.role, department }, status: 201,
  });
  assert.deepEqual(result, { invited: true, linkSent: true });
}

async function redeem(actor) {
  await call("redeem-sign-in-link", { actor, data: { email: actor.email, code: await emailCode(actor.email) } });
}

await call("send-setup-link", { data: { email: controller.email } });
await call("setup", {
  actor: controller, data: { email: controller.email, code: await emailCode(controller.email), name: "Northline Systems" }, status: 201,
});

const password = randomUUID() + "s9#";
await call("member", { actor: controller, data: { email: reviewer.email, role: reviewer.role, password }, status: 400 });
// A legitimate tenant identity can exist before it receives a workspace invitation.
const identity = await fetch(`http://${emulator}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=ledgerwell-test`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ email: reviewer.email, password, tenantId: tenant, returnSecureToken: true }),
  signal: AbortSignal.timeout(5000),
});
assert.equal(identity.status, 200);
const { idToken, localId } = await identity.json();
assert.ok(idToken && localId);

await invite(reviewer);
const pending = (await call("team", { actor: controller })).find(row => row.email === reviewer.email);
assert.ok(pending?.pending && !pending.active);
await call("sign-in", { data: { email: reviewer.email, password }, status: 403 });
await call("workspace", { actor: { cookie: `ledgerwell_session=${idToken}` }, status: 403 });
await call("member-access", { actor: controller, data: { email: reviewer.email, active: true }, status: 404 });
await call("redeem-sign-in-link", {
  data: { email: `wrong-${suffix}@ledgerwell.example`, code: await emailCode(reviewer.email) },
  status: 401,
});
assert.ok((await call("team", { actor: controller })).find(row => row.email === reviewer.email)?.pending);
await call("send-sign-in-link", { data: { email: reviewer.email } });
await redeem(reviewer);
const activated = await call("workspace", { actor: reviewer });
assert.equal(activated.role, "reviewer");
assert.equal(activated.uid, localId);
const active = (await call("team", { actor: controller })).find(row => row.email === reviewer.email);
assert.ok(active?.active && !active.pending);
await invite(preparer);
await redeem(preparer);
await call("member", {
  actor: preparer, data: { email: `uninvited-${suffix}@ledgerwell.example`, role: "reviewer" }, status: 403,
});
const create = (action, data, status = 201) => call(action, { data, actor: preparer, status });
const post = id => call("post", { actor: reviewer, data: { id } });

const journal = {
  id: randomUUID(), date: "2027-01-15", memo: "Allocated operating expenses",
  lines: [
    { account: "6100", amount: "11.00", department: "FIN" },
    { account: "6100", amount: "22.00", department: "OPS" },
    { account: "6100", amount: "4.00", department: null },
    { account: "1000", amount: "-37.00", department: null },
  ],
};
const batch = {
  id: randomUUID(), source: "allocated payroll",
  csv: [
    "reference,date,memo,account,amount,department",
    "payroll,2027-01-15,January payroll,5000,31.00,FIN",
    "payroll,2027-01-15,January payroll,5000,42.00,OPS",
    "payroll,2027-01-15,January payroll,5000,5.00,",
    "payroll,2027-01-15,January payroll,1000,-78.00,",
  ].join("\n"),
};
await create("draft", journal);
await create("batch-import", batch);

const browser = await chromium.launch();
try {
  for (const [width, height] of [[375, 600], [375, 812], [390, 844], [820, 900], [1280, 600], [1440, 900]]) {
    const context = await browser.newContext({ viewport: { width, height } });
    try {
      await context.addCookies([{ name: "ledgerwell_session", value: controller.cookie.split("=")[1], url: origin }]);
      const team = await context.newPage();
      await team.goto(origin);
      const navigation = team.getByRole("button", { name: "Open navigation" });
      if (width <= 720) await navigation.click();
      await team.getByRole("button", { name: "Team", exact: true }).click();
      const invitee = `cancel-${width}-${height}-${suffix}@ledgerwell.example`;
      await expect(team.getByLabel("Initial password")).toHaveCount(0);
      await team.getByLabel("Team member email").fill(invitee);
      await team.getByRole("button", { name: "Invite member" }).press("Enter");
      const pendingRow = team.getByRole("listitem").filter({ hasText: invitee });
      await expect(pendingRow.getByText(/Invitation pending/)).toBeVisible();
      const { violations } = await new AxeBuilder({ page: team }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
      assert.deepEqual(violations.map(({ id }) => id), [], `Team accessibility at ${width}px`);
      assert.ok(await team.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `Team fits at ${width}px`);
      const cancelledCode = await emailCode(invitee);
      await pendingRow.getByRole("button", { name: "Cancel invitation" }).click();
      await expect(pendingRow).toHaveCount(0);
      await call("redeem-sign-in-link", { data: { email: invitee, code: cancelledCode }, status: 403 });
    } finally {
      await context.close();
    }
  }
  const page = await browser.newPage();
  await call("send-sign-in-link", { data: { email: reviewer.email } });
  const link = new URL(origin);
  link.searchParams.set("entry", "sign-in");
  link.searchParams.set("oobCode", await emailCode(reviewer.email));
  await page.goto(link.href);
  await page.getByText("Enter the email address where you received the link.").waitFor();
  await page.getByLabel("Email").fill(reviewer.email);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();

  await page.getByRole("button", { name: journal.memo, exact: true }).click();
  const journalReview = page.getByRole("region", { name: `${journal.memo} record panel` });
  await expect(journalReview.getByRole("button", { name: "Post journal" })).toBeVisible();
  const journalRows = journalReview.locator("tbody tr");
  await expect(journalRows).toHaveCount(4);
  for (const [index, [account, allocation, amount]] of [
    ["Operating expense", "Finance (FIN)", "$11.00"],
    ["Operating expense", "Operations (OPS)", "$22.00"],
    ["Operating expense", "Unassigned", "$4.00"],
    ["Operating cash", "Unassigned", "−$37.00"],
  ].entries()) {
    const row = journalRows.nth(index);
    await expect(row.getByRole("cell", { name: allocation, exact: true })).toBeVisible();
    await expect(row.getByRole("cell")).toHaveText([account, allocation, amount]);
  }
  await page.getByRole("button", { name: "Close record" }).click();

  await page.getByRole("button", { name: "Journal batches", exact: true }).click();
  await page.getByRole("button", { name: batch.source, exact: true }).click();
  const batchReview = page.getByRole("region", { name: `${batch.source} record panel` });
  await expect(batchReview.getByRole("button", { name: "Post batch" })).toBeVisible();
  const batchRows = batchReview.locator("ol ul > li");
  await expect(batchRows).toHaveCount(4);
  for (const [index, [account, allocation, amount]] of [
    ["5000 · Payroll expense", "Finance (FIN)", "$31.00"],
    ["5000 · Payroll expense", "Operations (OPS)", "$42.00"],
    ["5000 · Payroll expense", "Unassigned", "$5.00"],
    ["1000 · Operating cash", "Unassigned", "−$78.00"],
  ].entries()) {
    const row = batchRows.nth(index);
    const department = `Department: ${allocation}`;
    await expect(row).toBeVisible();
    await expect(row).toHaveText(`${account} ${department} ${amount}`, { useInnerText: true });
    await expect(row.getByText(department, { exact: true })).toBeVisible();
    await expect(row.getByText(amount, { exact: true })).toBeVisible();
  }
} finally {
  await browser.close();
}

await post(journal.id);
await call("batch-post", { actor: reviewer, data: { id: batch.id } });
for (const [code, operating, payroll] of [
  ["FIN", "1100", "3100"],
  ["OPS", "2200", "4200"],
  [null, "3700", "7800"],
]) {
  const params = new URLSearchParams({ from: journal.date, through: journal.date });
  if (code) params.set("department", code);
  const report = await call("financial-statements?" + params, { actor: reviewer });
  assert.equal(report.department, code);
  assert.equal(report.profitLoss.find(row => row.code === "6100").cents, operating);
  assert.equal(report.profitLoss.find(row => row.code === "5000").cents, payroll);
}

const sep = "2026-09-30";
const oct = "2026-10-31";

const invoice = { id: randomUUID(), kind: "receivable", counterparty: "Arbor Labs", reference: "INV-021", account: "4000",
  date: "2026-09-05", due: "2026-09-25", amount: "500.00" };
const bill = { id: randomUUID(), kind: "payable", counterparty: "Wren Office", reference: "BILL-190", account: "6100",
  date: "2026-09-07", due: "2026-09-21", amount: "120.00" };
for (const item of [invoice, bill]) {
  await create("open-item", item);
  await create("open-item", item);
  await post(item.id);
}

const payment = { id: randomUUID(), kind: "payment", item: invoice.id, account: "1000", date: "2026-09-16", amount: "200.00" };
await create("settlement", payment);
await create("settlement", { ...payment, id: randomUUID(), amount: "301.00" }, 409);
await post(payment.id);
const transfer = { id: randomUUID(), kind: "payment", item: bill.id, account: "1000", date: "2026-09-19", amount: "120.00" };
await create("settlement", transfer);
await post(transfer.id);

const bank = {
  id: randomUUID(), account: "1000", start: "2026-09-01", end: sep, opening: "0.00", closing: "80.00",
  csv: 'reference,date,description,amount\nrcpt-901,2026-09-16,"Receipt, Arbor",200.00\npmt-410,2026-09-19,Vendor payment,-120.00',
};
await create("bank-import", { ...bank, closing: "81.00" }, 409);
assert.equal((await create("bank-import", bank)).id, bank.id);
assert.equal((await create("bank-import", { ...bank, id: randomUUID() })).id, bank.id);
await call("bank-reconcile", { actor: reviewer, data: { id: bank.id }, status: 409 });
await call("lock", { actor: controller, data: { date: sep }, status: 409 });
for (const [reference, transaction] of [["rcpt-901", payment], ["pmt-410", transfer]]) {
  const candidates = await call(`bank-candidates?id=${bank.id}&reference=${reference}`, { actor: preparer });
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].id, transaction.id);
  await create("bank-match", { id: bank.id, reference, journal: transaction.id, line: candidates[0].line_no }, 200);
}
await call("bank-reconcile", { actor: preparer, data: { id: bank.id }, status: 403 });
await call("bank-reconcile", { actor: reviewer, data: { id: bank.id } });
await call("lock", { actor: controller, data: { date: sep } });
assert.equal((await create("bank-import", bank)).id, bank.id);
await create("bank-match", { id: bank.id, reference: "rcpt-901", journal: null }, 409);

const credit = { id: randomUUID(), kind: "credit", item: invoice.id, account: "4000", date: "2026-10-02", amount: "25.00" };
await create("settlement", credit);
await post(credit.id);
for (const [date, outstanding] of [[sep, "30000"], [oct, "27500"]]) {
  const all = await call("open-items?date=" + date, { actor: reviewer });
  assert.equal(all.find(row => row.id === invoice.id).outstanding_cents, outstanding);
  assert.equal(all.find(row => row.id === bill.id).outstanding_cents, "0");
  const balance = await call("trial-balance?date=" + date, { actor: reviewer });
  assert.equal(balance.find(row => row.code === "1100").cents, outstanding);
  assert.equal(balance.find(row => row.code === "2000").cents, "0");
  assert.equal(balance.find(row => row.code === "1000").cents, "8000");
}
console.log("Bank import, document posting, partial payments, statement reconciliation, locked close and prior-period aging passed.");

const payroll = {
  id: randomUUID(), source: "Payroll provider",
  csv: "reference,date,memo,account,amount\nOCT-PP-4,2026-10-15,October payroll,5000,12.34\nOCT-PP-4,2026-10-15,October payroll,1000,-12.34",
};
await create("batch-import", { ...payroll, csv: payroll.csv.replace("-12.34","-12.00") }, 400);
assert.equal((await create("batch-import", payroll)).id, payroll.id);
assert.equal((await create("batch-import", { ...payroll, id: randomUUID() })).id, payroll.id);
const payrollJournals = await call("batch-detail?id=" + payroll.id, { actor: reviewer });
assert.equal(payrollJournals.length, 1);
assert.deepEqual(payrollJournals[0].lines.map(line => line.department), [null, null]);
await call("post", { actor: reviewer, data: { id: payrollJournals[0].id }, status: 409 });
await call("batch-post", { actor: preparer, data: { id: payroll.id }, status: 403 });
await call("batch-post", { actor: reviewer, data: { id: payroll.id } });
await call("batch-post", { actor: reviewer, data: { id: payroll.id } });

const octoberBank = { id: randomUUID(), account: "1000", start: "2026-10-01", end: oct, opening: "80.00", closing: "67.66",
  csv: "reference,date,description,amount\npp-oct-4,2026-10-15,Payroll,-12.34" };
await create("bank-import", octoberBank);
const octoberMatches = await call(`bank-candidates?id=${octoberBank.id}&reference=pp-oct-4`, { actor: preparer });
assert.equal(octoberMatches.length,1);
assert.equal(octoberMatches[0].id,payrollJournals[0].id);
await create("bank-match", { id: octoberBank.id, reference: "pp-oct-4", journal: octoberMatches[0].id, line: octoberMatches[0].line_no }, 200);
await call("bank-reconcile", { actor: reviewer, data: { id: octoberBank.id } });
await call("lock", { actor: controller, data: { date: oct } });

const october = await call("financial-statements?from=2026-10-01&through=2026-10-31", { actor: reviewer });
assert.equal(october.netIncome, "-3734");
assert.equal(october.totalAssets, "34266");
assert.equal(october.totalLiabilitiesAndEquity, october.totalAssets);
const september = await call("financial-statements?from=2026-09-01&through=2026-09-30", { actor: reviewer });
assert.equal(september.netIncome, "38000");
assert.equal(september.totalAssets, "38000");
assert.equal(september.totalLiabilitiesAndEquity, september.totalAssets);
console.log("Batch import, protected review, income statements and balance sheets tied out over two periods.");

const taxed = { id: randomUUID(), kind: "receivable", counterparty: "Cedar Software", reference: "INV-109",
  account: "4000", department: "SAL", date: "2026-11-01", due: "2026-11-30", amount: "100.00",
  tax: { jurisdiction: "Test jurisdiction", reference: "tax-ref-412", taxable: "100.00", charged: "8.25" } };
await create("open-item", taxed);
await create("open-item", taxed);
await post(taxed.id);
const tax = await call("us-tax-report?from=2026-11-01&through=2026-11-30", { actor: reviewer });
assert.equal(tax.sourceTax, "825");
assert.equal(tax.ledgerMovement, "825");
assert.equal(tax.rows[0].reference, taxed.reference);
await call("us-tax-report?from=2026-11-01&through=2026-11-30", { actor: preparer, status: 403 });
const department = await call("financial-statements?from=2026-11-01&through=2026-11-30&department=SAL", { actor: reviewer });
assert.equal(department.netIncome, "10000");
assert.equal(department.balanceSheet, null);

const contractor = { ...bill, id: randomUUID(), counterparty: "Milo Consulting", reference: "CON-019",
  date: "2026-11-01", due: "2026-11-30", amount: "325.00", reportingVendor: true };
await create("open-item", contractor);
await post(contractor.id);
const payout = { id: randomUUID(), kind: "payment", item: contractor.id, account: "1000", date: "2026-11-09", amount: "325.00" };
await create("settlement", payout, 400);
await create("settlement", { ...payout, method: "ach" });
await post(payout.id);
const vendor = await call("us-vendor-report?year=2026", { actor: reviewer });
assert.deepEqual(vendor.rows, [{ counterparty: "Milo Consulting", payment_method: "ach", paid_cents: "32500", payments: 1 }]);
console.log("Department profit and loss and source-based US tax handoffs passed.");

if (process.env.LEDGERWELL_VOLUME_TEST === "1") {
  const started = performance.now();
  const size = 500;
  for (let batch = 0; batch < 50; batch++) {
    const rows = ["reference,date,memo,account,amount,department"];
    for (let i = 0; i < size; i++) {
      const ref = `volume-${batch}-${i}`;
      rows.push(`${ref},2026-12-01,Volume fixture,5000,1.00,FIN`, `${ref},2026-12-01,Volume fixture,1000,-1.00,`);
    }
    const id = randomUUID();
    await create("batch-import", { id, source: "Volume fixture", csv: rows.join("\n") });
    await call("batch-post", { actor: reviewer, data: { id } });
  }
  const reviewers = [reviewer];
  for (let i = 0; i < 9; i++) {
    const actor = { email: `volume-${i}-${suffix}@ledgerwell.example`, role: "reviewer" };
    await invite(actor);
    await redeem(actor);
    reviewers.push(actor);
  }
  const reads = performance.now();
  const reports = await Promise.all(reviewers.map(actor => call("financial-statements?from=2026-12-01&through=2026-12-31&department=FIN", { actor })));
  assert.ok(reports.every(report => report.netIncome === "-2500000"));
  console.log(JSON.stringify({
    journalLines: size * 50 * 2, independentlyPostedJournals: size * 50, reviewSessions: reviewers.length,
    batchAndAccountsMs: Math.round(reads - started), concurrentReportMs: Math.round(performance.now() - reads),
  }));
}

const departmentReader = {
  email: process.env.LEDGERWELL_TEST_READER_EMAIL ?? `department-${suffix}@ledgerwell.example`,
  role: "department-reader",
};
await invite(departmentReader, "SAL");
await redeem(departmentReader);
const scoped = await call("financial-statements?from=2026-11-01&through=2026-11-30",{ actor:departmentReader });
assert.equal(scoped.department,"SAL");
assert.equal(scoped.netIncome,"10000");
assert.equal(scoped.balanceSheet,null);
await call("financial-statements?from=2026-11-01&through=2026-11-30&department=FIN",{ actor:departmentReader,status:403 });
await call("journals",{ actor:departmentReader,status:403 });
await call(`batch-detail?id=${batch.id}`, { actor: departmentReader, status: 403 });
await call("draft",{ actor:departmentReader,data:{},status:403 });
await call("member-access",{ actor:controller,data:{ email:departmentReader.email,active:false } });
await call("workspace",{ actor:departmentReader,status:403 });
await call("member-access",{ actor:controller,data:{ email:departmentReader.email,active:true } });
assert.equal((await call("workspace",{ actor:departmentReader })).role,"department-reader");
console.log("Department readers are confined to their own profit and loss, and disabling access takes effect immediately.");
