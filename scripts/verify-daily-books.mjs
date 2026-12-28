import { checkUnappliedReceipts } from "../.neander/certify.mjs";
import { receiptsJourney } from "../.neander/certify-browser.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { deleteApp, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import AxeBuilder from "@axe-core/playwright";
import { chromium, devices, expect, webkit } from "@playwright/test";
import pg from "pg";
import {
  checkPayoutAndReceivables, checkSingleReceiptPayout, checkSavedReconciliation, checkStatementVoid, manualStatementFixtures,
  statementExclusionFixture, bankRuleFixtures, suggestedMatchFixture, checkHostedAch, checkStructuredBills, checkJournalCsvImport,
  checkInvoiceDraftCorrection, checkStoreLocations, postInvoiceFixture, checkOpeningBalances, checkLinkedDraftRejection,
} from "../.neander/certify.mjs";
import {
  payoutBrowserJourney, singleReceiptPayoutJourney, manualJournalJourney, manualStatementJourneys,
  statementExclusionJourney, bankRuleJourney, suggestedMatchJourney, achBatchJourney, journalCsvBrowserJourney,
  invoiceDraftJourney, storeLocationJourney, structuredBillJourney, openingBalanceJourney,
} from "../.neander/certify-browser.mjs";

const origin = process.env.LEDGERWELL_TEST_ORIGIN;
const emulator = process.env.FIREBASE_AUTH_EMULATOR_HOST;
const project = process.env.NEANDER_AUTH_PROJECT_ID;
const tenant = process.env.NEANDER_AUTH_TENANT_ID;
assert.ok(origin && /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin)
  && /^127\.0\.0\.1:\d+$/.test(emulator ?? "") && project && tenant, "Use a fresh local workspace and identity emulator.");
const connectionString = process.env.DATABASE_URL;
assert.ok(connectionString, "Set DATABASE_URL to the app's isolated test database.");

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
  assert.equal(response.status, status, `${action}: ${value?.message ?? ""}`);
  const session = response.headers.getSetCookie().find(value => /^ledgerwell_session=[^;]/.test(value))?.split(";")[0];
  if (["setup", "redeem-sign-in-link"].includes(action) && response.ok) {
    assert.ok(actor && session, "Verified redemption must issue a session");
    actor.cookie = session;
  } else {
    assert.equal(session, undefined, "Only verified redemption issues a session");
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
  assert.ok(code, "The intended recipient received a sign-in link");
  return code;
}

async function redeem(actor) {
  await call("redeem-sign-in-link", { actor, data: { email: actor.email, code: await emailCode(actor.email) } });
}

async function invite(actor, role = actor.role, department) {
  const result = await call("member", { actor: controller, data: { email: actor.email, role, department }, status: 201 });
  assert.deepEqual(result, { invited: true, linkSent: true });
}

await call("send-setup-link", { data: { email: controller.email } });
await call("setup", { actor: controller, data: { email: controller.email, code: await emailCode(controller.email), name: "Northline Systems" }, status: 201 });
const claimedWorkspace = await call("workspace", { actor: controller });
assert.equal(claimedWorkspace.role, "controller");
assert.equal(claimedWorkspace.email, controller.email);
await invite(preparer);
await redeem(preparer);

const oldPassword = randomUUID() + "s9#";
await call("member", { actor: preparer, data: { email: reviewer.email, role: reviewer.role }, status: 403 });
await call("member", { actor: controller, data: { email: reviewer.email, role: reviewer.role, password: oldPassword }, status: 400 });
await invite(reviewer);
const pending = (await call("team", { actor: controller })).find(row => row.email === reviewer.email);
assert.ok(pending?.pending && !pending.active);
await call("member-access", { actor: controller, data: { email: reviewer.email, active: true }, status: 404 });
await call("workspace", { actor: reviewer, status: 401 });
await call("redeem-sign-in-link", { data: { email: preparer.email, code: await emailCode(reviewer.email) }, status: 401 });
await call("send-sign-in-link", { data: { email: reviewer.email } });
await redeem(reviewer);
assert.equal((await call("workspace", { actor: reviewer })).role, "reviewer");

const legacy = { email: `legacy-${suffix}@ledgerwell.example`, uid: randomUUID() };
const firebase = initializeApp({ projectId: project }, "legacy-member-fixture");
const legacyDb = new pg.Client({ connectionString, connectionTimeoutMillis: 5000 });
await legacyDb.connect();
try {
  await getAuth(firebase).tenantManager().authForTenant(tenant)
    .createUser({ uid: legacy.uid, email: legacy.email, password: oldPassword });
  const workspace = await call("workspace", { actor: controller });
  await legacyDb.query("insert into members (workspace_id,uid,email,role) values ($1,$2,$3,'reviewer')",
    [workspace.workspace_id, legacy.uid, legacy.email]);
} finally {
  await legacyDb.end();
  await deleteApp(firebase);
}

const legacySession = await fetch(
  `http://${emulator}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=ledgerwell-test`,
  { method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(5000),
    body: JSON.stringify({ tenantId: tenant, email: legacy.email, password: oldPassword, returnSecureToken: true }) },
);
assert.equal(legacySession.status, 200);
const { idToken: legacyToken } = await legacySession.json();
assert.ok(legacyToken);
const oldActor = { cookie: `ledgerwell_session=${legacyToken}` };
await call("workspace", { actor: oldActor, status: 401 });
await call("sign-in", { data: { email: legacy.email, password: oldPassword }, status: 401 });
await call("send-sign-in-link", { data: { email: legacy.email } });
await redeem(legacy);
assert.equal((await call("workspace", { actor: legacy })).uid, legacy.uid);
await call("workspace", { actor: oldActor, status: 401 });
await call("sign-in", { data: { email: legacy.email, password: oldPassword }, status: 401 });
console.log("Pending invitations require verified redemption. Legacy credentials lose workspace access and verified recovery preserves the UID.");

const create = (action, data, status = 201) => call(action, { data, actor: preparer, status });
const post = id => call("post", { actor: reviewer, data: { id } });
const readBank = id => call("statement?id=" + id, { actor: reviewer });
const approveBank = (id, matchRevision, status = 200, actor = reviewer) =>
  call("bank-reconcile", { actor, data: { id, matchRevision }, status });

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

const rejectedDraft = { ...journal, id: randomUUID(), date: "2026-08-31", memo: "Duplicate operating expense" };
await create("draft", rejectedDraft);
const rejection = { id: rejectedDraft.id };
const periodClose = { actor: controller, data: { date: rejectedDraft.date } };
assert.match((await call("lock", { ...periodClose, status: 409 })).message, /outstanding journals/);
await call("reject", { actor: preparer, data: rejection, status: 403 });
const ownDraft = { ...journal, id: randomUUID(), memo: "Reviewer’s own submission" };
await call("draft", { actor: reviewer, data: ownDraft, status: 201 });
await call("reject", { actor: reviewer, data: { id: ownDraft.id }, status: 403 });
await call("reject", { actor: controller, data: { id: ownDraft.id } });

const { workspace_id: workspaceId, uid: reviewerId } = await call("workspace", { actor: reviewer });
const { uid: preparerId } = await call("workspace", { actor: preparer });
const pendingAttachment = [workspaceId, rejectedDraft.id, randomUUID(), preparerId];
const pendingBeforePosting = [workspaceId, journal.id, randomUUID(), preparerId];
const storedBeforePosting = [workspaceId, journal.id, randomUUID(), preparerId];
const insertPending = `insert into journal_attachments (workspace_id,journal_id,id,name,size,sha256,actor)
  values ($1,$2,$3,'receipt.txt',1,repeat('a',64),$4)`;
const finalizePending = "update journal_attachments set stored_at=now() where workspace_id=$1 and journal_id=$2 and id=$3 and stored_at is null";
const rejectionDb = new pg.Client({ connectionString, connectionTimeoutMillis: 5000, statement_timeout: 5000 });
const browser = await chromium.launch();
try {
  await rejectionDb.connect();
  await rejectionDb.query(insertPending, pendingAttachment);
  await rejectionDb.query(insertPending, pendingBeforePosting);
  await rejectionDb.query(insertPending, storedBeforePosting);
  assert.equal((await rejectionDb.query(finalizePending, storedBeforePosting.slice(0, 3))).rowCount, 1);
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(origin);
  await page.getByLabel("Email").fill(reviewer.email);
  await page.getByRole("button", { name: "Send sign-in link" }).click();
  await expect(page.getByRole("status")).toContainText("check your email");
  await page.goto(origin + "/?" + new URLSearchParams({ entry: "sign-in", oobCode: await emailCode(reviewer.email) }));
  await page.getByLabel("Email").fill(reviewer.email);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("button", { name: journal.memo, exact: true })).toBeVisible();

  const linkedRejection = await checkLinkedDraftRejection(call, { controller, preparer, reviewer }, async record => {
    await page.reload();
    await page.getByRole("button", { name: "Journal batches", exact: true }).click();
    await page.getByRole("button", { name: record.source, exact: true }).click();
    const panel = page.getByRole("region", { name: `${record.source} record panel` });
    const reject = panel.getByRole("button", { name: "Reject batch" });
    const dialog = page.getByRole("alertdialog", { name: "Reject this batch?" });
    const confirm = dialog.getByRole("button", { name: "Confirm rejection" });
    for (const [width, height] of [[1440, 900], [820, 900], [1280, 600], [375, 600], [375, 812]]) {
      await page.setViewportSize({ width, height });
      await reject.press("Enter");
      await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
      await expect.poll(() => dialog.evaluate(element => getComputedStyle(element).opacity)).toBe("1");
      const box = await dialog.boundingBox();
      assert.ok(box && box.x >= 0 && box.y >= 0 && box.x + box.width <= width + 1 && box.y + box.height <= height + 1);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      if (width === 1440 || (width === 375 && height === 812)) {
        const { violations } = await new AxeBuilder({ page }).include('[role="alertdialog"]')
          .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
        assert.deepEqual(violations, [], `Batch rejection confirmation accessibility at ${width}x${height}`);
      }
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
      await expect(reject).toBeFocused();
    }
    await reject.press("Enter");
    const [response] = await Promise.all([
      page.waitForResponse(result => new URL(result.url()).pathname === "/api/ledger/batch-reject" &&
        result.request().method() === "POST"),
      confirm.press("Enter"),
    ]);
    assert.equal(response.status(), 200);
    assert.deepEqual(response.request().postDataJSON(), { id: record.id });
    await expect(panel.getByText("Batch rejected.", { exact: true })).toBeVisible();
    await expect(panel.getByRole("button", { name: "Post batch" })).toBeHidden();
    await expect(reject).toBeHidden();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByRole("button", { name: "Close record" }).click();
    await page.getByRole("navigation", { name: "Workspace", exact: true })
      .getByRole("button", { name: "Journals", exact: true }).click();
  });
  const { rows: linkedAudit } = await rejectionDb.query(
    `select actor,action,target from audit_events
     where workspace_id=$1 and target in ($2,$3) and action like '%.rejected'
     order by action collate "C"`,
    [workspaceId, linkedRejection.bill, linkedRejection.batch]);
  assert.deepEqual(linkedAudit, [
    { actor: reviewerId, action: "journal.rejected", target: linkedRejection.bill },
    { actor: reviewerId, action: "journal_batch.rejected", target: linkedRejection.batch },
  ]);
  console.log("Independent rejection retired a linked bill and an entire CSV batch, prevented posting, and allowed period close.");

  await page.getByRole("button", { name: journal.memo, exact: true }).click();
  const journalReview = page.getByRole("region", { name: `${journal.memo} record panel` });
  await expect(journalReview.getByRole("button", { name: "Post journal" })).toBeVisible();
  const journalRows = journalReview.locator("tbody tr");
  await expect(journalRows).toHaveCount(4);
  for (const [index, [account, allocation, debit, credit]] of [
    ["Operating expense", "Finance (FIN)", "$11.00", "—"],
    ["Operating expense", "Operations (OPS)", "$22.00", "—"],
    ["Operating expense", "Unassigned", "$4.00", "—"],
    ["Operating cash", "Unassigned", "—", "$37.00"],
  ].entries()) {
    const row = journalRows.nth(index);
    await expect(row.getByRole("cell", { name: allocation, exact: true })).toBeVisible();
    await expect(row.getByRole("cell")).toHaveText([account, allocation, debit, credit]);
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

  await page.getByRole("button", { name: "Close record" }).click();
  await page.getByRole("navigation", { name: "Workspace", exact: true })
    .getByRole("button", { name: "Journals", exact: true }).click();
  await page.getByRole("button", { name: rejectedDraft.memo, exact: true }).click();
  const draftReview = page.getByRole("region", { name: `${rejectedDraft.memo} record panel` });
  const rejectButton = draftReview.getByRole("button", { name: "Reject journal" });
  const dialog = page.getByRole("alertdialog", { name: "Reject this journal?" });
  const cancel = dialog.getByRole("button", { name: "Cancel" });
  const confirm = dialog.getByRole("button", { name: "Confirm rejection" });
  for (const [width, height] of [[1440, 900], [820, 900], [1280, 600], [375, 600], [375, 812]]) {
    await page.setViewportSize({ width, height });
    await rejectButton.press("Enter");
    await expect(dialog).toBeVisible();
    await expect(cancel).toBeFocused();
    // A visible Radix dialog can still be fading in when axe samples its colors.
    await expect.poll(() => dialog.evaluate(element =>
      getComputedStyle(element).opacity === "1" &&
      !element.getAnimations({ subtree: true }).some(animation => animation.pending || animation.playState === "running"),
    )).toBe(true);
    const box = await dialog.boundingBox();
    assert.ok(box && box.x >= 0 && box.y >= 0 && box.x + box.width <= width + 1 && box.y + box.height <= height + 1);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    for (const action of [cancel, confirm]) {
      const target = await action.boundingBox();
      assert.ok(target && target.width >= 44 && target.height >= 44);
    }
    if (width === 1440 || (width === 375 && height === 812)) {
      const { violations } = await new AxeBuilder({ page }).include('[role="alertdialog"]')
        .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
      assert.deepEqual(violations.map(({ id, nodes }) => ({
        id,
        nodes: nodes.map(({ target, failureSummary }) => ({ target, failureSummary })),
      })), [], `Journal rejection confirmation accessibility at ${width}x${height}`);
    }
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(rejectButton).toBeFocused();
  }
  await rejectButton.press("Enter");
  const [rejectResponse] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === "/api/ledger/reject" && response.request().method() === "POST"),
    confirm.press("Enter"),
  ]);
  assert.equal(rejectResponse.status(), 200);
  assert.deepEqual(rejectResponse.request().postDataJSON(), rejection);
  await expect(dialog).toBeHidden();
  await expect(draftReview.getByText("Rejected", { exact: true })).toBeVisible();
  await expect(draftReview.getByRole("button", { name: "Post journal" })).toBeHidden();
  await expect(rejectButton).toBeHidden();

  assert.match((await call("post", { actor: reviewer, data: rejection, status: 409 })).message, /has been rejected/);
  assert.match((await create("draft", rejectedDraft, 409)).message, /has been rejected/);
  await call("reject", { actor: reviewer, data: rejection });
  const { rows: audit } = await rejectionDb.query(
    "select actor from audit_events where workspace_id=$1 and target=$2 and action='journal.rejected'", [workspaceId, rejectedDraft.id]);
  assert.deepEqual(audit, [{ actor: reviewerId }]);
  await assert.rejects(rejectionDb.query(
    "update journals set posted_by=$3,posted_at=now() where workspace_id=$1 and id=$2",
    [workspaceId, rejectedDraft.id, reviewerId]), { constraint: "journals_posting_rejection_exclusive" });
  await assert.rejects(rejectionDb.query(finalizePending, pendingAttachment.slice(0, 3)),
    { constraint: "journal_attachment_open_for_upload" });
  await assert.rejects(rejectionDb.query(insertPending, [workspaceId, rejectedDraft.id, randomUUID(), preparerId]),
    { constraint: "journal_attachment_open_for_upload" });
  const { rows: [file] } = await rejectionDb.query(
    "select stored_at from journal_attachments where workspace_id=$1 and journal_id=$2 and id=$3", pendingAttachment.slice(0, 3));
  assert.equal(file.stored_at, null);
  assert.deepEqual(await call("lock", periodClose), { lockedThrough: rejectedDraft.date });
  console.log("Browser rejection cleared the period-close blocker. Posting and attachment finalization stayed blocked.");
  await post(journal.id);
  await assert.rejects(rejectionDb.query(finalizePending, pendingBeforePosting.slice(0, 3)),
    { constraint: "journal_attachment_open_for_upload" });
  const visible = await call("attachments?journal=" + journal.id, { actor: reviewer });
  assert.deepEqual(visible.map(attachment => attachment.id), [storedBeforePosting[2]]);
  console.log("Posted journals kept previously finalized attachments and denied legacy finalization.");
} finally {
  await browser.close();
  await rejectionDb.end();
}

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
  if (item.kind === "receivable") await postInvoiceFixture(call, reviewer, item.id);
  else await post(item.id);
}

const payment = { id: randomUUID(), kind: "payment", item: invoice.id, account: "1000", date: "2026-09-16", amount: "200.00" };
const rejectedSettlement = { ...payment, id: randomUUID(), amount: "500.00" };
await create("settlement", rejectedSettlement);
await create("settlement", payment, 409);
await call("reject", { actor: reviewer, data: { id: rejectedSettlement.id } });
assert.match((await call("post", { actor: reviewer, data: { id: rejectedSettlement.id }, status: 409 })).message, /has been rejected/);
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
const mappedBank = {
  ...bank, csvFormat: "signed-reversed",
  csv: 'Ref,Posted Date,Memo,Transaction Amount\nrcpt-901,2026/09/16,"Receipt, Arbor",-200.00\npmt-410,19/09/2026,Vendor payment,+120.00',
};
const preview = await create("bank-import-preview", mappedBank, 200);
assert.deepEqual([preview.opening, preview.movement, preview.closing], ["0", "8000", "8000"]);
assert.deepEqual(preview.lines.map(row => [row.date, row.cents]), [["2026-09-16", "20000"], ["2026-09-19", "-12000"]]);
assert.deepEqual(preview.mapping.map(column => column.header), ["Ref", "Posted Date", "Memo", "Transaction Amount"]);
await create("bank-import", mappedBank, 409);
await create("bank-import", { ...mappedBank, opening: "1.00", closing: "81.00", previewHash: preview.hash }, 409);
assert.ok(!(await call("statements", { actor: reviewer })).some(row => row.account_code === bank.account && row.ends_on === bank.end));
const bankReceipt = await create("bank-import", bank);
const storedBank = (await call("statements", { actor: reviewer })).find(row => row.id === bank.id);
assert.ok(storedBank, "The receipt identifies a saved statement");
assert.deepEqual(bankReceipt, { id: bank.id, accountName: storedBank.name, startsOn: bank.start, endsOn: bank.end, lineCount: 2 });
assert.deepEqual(await create("bank-import", { ...bank, id: randomUUID() }), bankReceipt);
assert.deepEqual(await create("bank-import", { ...mappedBank, previewHash: preview.hash }), bankReceipt);
const unmatchedBank = await readBank(bank.id);
const unmatchedApproval = await approveBank(bank.id, unmatchedBank.matchRevision, 409);
assert.equal(unmatchedApproval.message, "Match every bank transaction and resolve the statement difference.");
await call("lock", { actor: controller, data: { date: sep }, status: 409 });
for (const [reference, transaction] of [["rcpt-901", payment], ["pmt-410", transfer]]) {
  const candidates = await call(`bank-candidates?id=${bank.id}&reference=${reference}`, { actor: preparer });
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].id, transaction.id);
  await create("bank-match", { id: bank.id, reference, journal: transaction.id, line: candidates[0].line_no }, 200);
}
const reviewedBank = await readBank(bank.id);
assert.equal(reviewedBank.matchRevision, unmatchedBank.matchRevision + 2);
assert.deepEqual(reviewedBank.lines.map(line => line.journal_id), [payment.id, transfer.id]);
await approveBank(bank.id, reviewedBank.matchRevision, 403, preparer);

// Clearing and restoring a match keeps the statement fully matched but invalidates the earlier review.
const [receipt] = reviewedBank.lines;
await create("bank-match", { id: bank.id, reference: receipt.reference, journal: null }, 200);
await create("bank-match", {
  id: bank.id, reference: receipt.reference, journal: receipt.journal_id, line: receipt.journal_line_no,
}, 200);

const staleApproval = await approveBank(bank.id, reviewedBank.matchRevision, 409);
assert.equal(staleApproval.message, "Matches changed. Reload the statement and review them again.");

const db = new pg.Client({ connectionString, connectionTimeoutMillis: 5000, statement_timeout: 5000 });
await db.connect();
try {
  const importAudit = await db.query(
    "select count(*)::int as count from audit_events where workspace_id=$1 and target=$2 and action='statement.imported'",
    [workspaceId, bank.id],
  );
  assert.equal(importAudit.rows[0].count, 1, "Preview and retries left exactly one import audit event");
  const readReconciliation = async () => {
    const { rows } = await db.query(
      `select s.reconciled_at, s.reconciled_by, (select count(*)::int from audit_events a
       where a.workspace_id=s.workspace_id and a.target=s.id::text and a.action='statement.reconciled') as audit_count
       from bank_statements s where s.workspace_id=$1 and s.id=$2`,
      [workspaceId, bank.id],
    );
    assert.equal(rows.length, 1, "Expected the imported statement in the isolated database");
    return rows[0];
  };
  assert.deepEqual(await readReconciliation(), { reconciled_at: null, reconciled_by: null, audit_count: 0 });

  const reloadedBank = await readBank(bank.id);
  assert.equal(reloadedBank.matchRevision, reviewedBank.matchRevision + 2);
  assert.deepEqual(reloadedBank.lines, reviewedBank.lines);
  await approveBank(bank.id, reloadedBank.matchRevision);
  const reconciledBank = await readReconciliation();
  assert.ok(reconciledBank.reconciled_at);
  assert.equal(reconciledBank.reconciled_by, reviewerId);
  assert.equal(reconciledBank.audit_count, 1);

  // August is already locked, and the operating cash account has a September statement.
  const pendingBank = {
    id: randomUUID(), account: "2100", start: "2026-09-01", end: sep, opening: "10.00", closing: "25.00",
    csvFormat: "signed",
    csv: "Ref,Posted Date,Memo,Transaction Amount\nseptember-deposit,2026/09/16,Fictional September deposit,15.00",
  };
  const beforeLock = await create("bank-import-preview", pendingBank, 200);
  assert.equal(beforeLock.alreadyImported, false);
  assert.deepEqual([beforeLock.movement, beforeLock.count], ["1500", 1]);
  assert.equal(typeof beforeLock.hash, "string");
  assert.deepEqual(await call("lock", { actor: controller, data: { date: sep } }), { lockedThrough: sep });
  const confirmation = await create("bank-import", { ...pendingBank, previewHash: beforeLock.hash }, 409);
  assert.match(confirmation.message, /locked period/);
  assert.match((await create("bank-import-preview", pendingBank, 409)).message, /locked period/);
  const { rows: [writes] } = await db.query(`
    select (select count(*)::int from bank_statements
            where workspace_id=$1 and (id=$2::uuid or (account_code=$3 and starts_on <= $5 and ends_on >= $4))) as statements,
           (select count(*)::int from audit_events
            where workspace_id=$1 and target=$2::uuid::text and action='statement.imported') as imports
    `, [workspaceId, pendingBank.id, pendingBank.account, pendingBank.start, pendingBank.end]);
  assert.deepEqual(writes, { statements: 0, imports: 0 }, "Confirmation after lock left no statement or import audit event");
} finally {
  await db.end();
}
console.log("Stale bank approval returned 409 without closing or auditing the statement. Reloaded approval succeeded.");
console.log("Statement previewed before close could not be confirmed after lock and left no statement or import audit event.");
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
assert.match((await call("reject", { actor: reviewer, data: { id: payrollJournals[0].id }, status: 409 })).message, /as part of its import batch/);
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
await approveBank(octoberBank.id, (await readBank(octoberBank.id)).matchRevision);
let reapprovedStatement;
async function voidInBrowser(id, reason) {
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ baseURL: origin, viewport: { width: 1440, height: 900 } });
    const name = "ledgerwell_session";
    await context.addCookies([{ name, value: reviewer.cookie.slice(name.length + 1), url: origin }]);
    const page = await context.newPage();
    await page.goto("/#statements/" + id);
    const trigger = page.getByRole("button", { name: "Void statement", exact: true });
    const dialog = page.getByRole("alertdialog", { name: "Void this statement?" });
    await trigger.focus();
    await trigger.press("Enter");
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
    await page.setViewportSize({ width: 390, height: 844 });
    await trigger.click();
    await expect(dialog).toBeVisible();
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "Void confirmation fits on mobile");
    await dialog.getByLabel("Reason for voiding").fill(reason);
    await dialog.getByRole("button", { name: "Confirm void" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole("status").filter({ hasText: "Voided" })).toBeFocused();
    await expect(page.getByText("Void reason · " + reason)).toBeVisible();
    await expect(page.getByRole("button", { name: "Reconcile statement" })).toHaveCount(0);
  } finally {
    await browser.close();
  }
}

async function reapproveInBrowser(id) {
  reapprovedStatement = id;
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ baseURL: origin });
    const name = "ledgerwell_session";
    await context.addCookies([{ name, value: reviewer.cookie.slice(name.length + 1), url: origin }]);
    const page = await context.newPage();
    await page.goto("/#statements/" + id);
    const review = page.getByRole("region", { name: "Reconciliation reapproval" });
    const approve = review.getByRole("button", { name: "Reapprove reconciliation", exact: true });
    await expect(review.getByText("Fictional bank review adjustment", { exact: true })).toBeVisible();
    for (const [width, height] of [[1440, 900], [820, 900], [375, 812], [1280, 600], [375, 600]]) {
      await page.setViewportSize({ width, height });
      await expect(approve).toBeVisible();
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "Reconciliation review fits the viewport");
      if (width === 1440 || height === 812) {
        const scan = await new AxeBuilder({ page }).include('[aria-label="Reconciliation reapproval"]')
          .withTags(["wcag2a", "wcag2aa"]).analyze();
        assert.deepEqual(scan.violations.map(violation => violation.id), [], "Reconciliation reapproval accessibility");
      }
    }
    await approve.focus();
    await approve.press("Enter");
    await expect(page.getByRole("status").filter({ hasText: "Reconciliation reapproved." })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Saved reconciliation report" })).toBeFocused();
    await expect(review).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Download original CSV" })).toHaveAttribute("href",
      "/api/ledger/reconciliation-export?id=" + id + "&view=original");
  } finally {
    await browser.close();
  }
}

const voidedStatement = await checkStatementVoid(call, { controller, preparer, reviewer }, { voidInBrowser, reapproveInBrowser });
const voidAudit = new pg.Pool({ connectionString });
try {
  const { rows } = await voidAudit.query(
    "select actor from audit_events where workspace_id=$1 and target=$2 and action='statement.voided'",
    [workspaceId, voidedStatement],
  );
  assert.deepEqual(rows, [{ actor: reviewerId }], "Voiding and retrying records exactly one reviewer audit event");
  const reapprovals = await voidAudit.query(
    "select actor from audit_events where workspace_id=$1 and target=$2 and action='statement.reapproved'",
    [workspaceId, reapprovedStatement],
  );
  assert.deepEqual(reapprovals.rows, [{ actor: reviewerId }], "Reapproval and retry record exactly one reviewer audit event");
} finally {
  await voidAudit.end();
}
console.log("The controller could not void their own import. Independent statement void preserved history, released the corrected import and cleared the period close.");
console.log("Period close required current bank reconciliation evidence. Reapproval preserved the original report, and postings after the cutoff left approval current.");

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
await postInvoiceFixture(call, reviewer, taxed.id);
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
    const actor = { email: `volume-${i}-${suffix}@ledgerwell.example` };
    await invite(actor, "reviewer");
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
};
await invite(departmentReader, "department-reader", "SAL");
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

await checkPayoutAndReceivables(call, { controller, preparer, reviewer }, async fixture => {
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ baseURL: origin, viewport: { width: 1440, height: 900 } });
    const name = "ledgerwell_session";
    await context.addCookies([{ name, value: preparer.cookie.slice(name.length + 1), url: origin }]);
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    await payoutBrowserJourney(page, (name, passed) => assert(passed, name), fixture);
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto("/#statements/" + fixture.statement);
    const components = page.getByRole("list", { name: "Matched payout components" });
    await components.getByRole("link", { name: "Card processing fee" }).waitFor();
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "Grouped payout fits the mobile viewport");
    await singleReceiptPayoutJourney(page, (name, passed) => assert(passed, name),
      options => checkSingleReceiptPayout(call, { preparer, reviewer }, options), preparer.cookie);
  } finally {
    await browser.close();
  }
});
console.log("Single invoice receipt and grouped card payout, source links, replay, undo, grouped void and component reuse, one-to-one matching, and $75 allocated receivables trace passed.");

const close = await checkSavedReconciliation(call, { controller, preparer, reviewer }, async id => {
  const auditDb = new pg.Client({ connectionString, connectionTimeoutMillis: 5000, statement_timeout: 5000 });
  await auditDb.connect();
  try {
    const { rowCount } = await auditDb.query(
      "select 1 from audit_events where workspace_id=$1 and target=$2 and action='statement.reconciled'",
      [workspaceId, id],
    );
    assert.equal(rowCount, 0, "A discrepancy must leave no reconciliation audit event");
  } finally {
    await auditDb.end();
  }
});
const exportResponse = await fetch(origin + "/api/ledger/reconciliation-export?id=" + close.first, {
  headers: { cookie: reviewer.cookie }, signal: AbortSignal.timeout(5000),
});
assert.equal(exportResponse.status, 200);
assert.match(exportResponse.headers.get("content-type"), /^text\/csv/);
const csvReport = await exportResponse.text();
assert(csvReport.includes('"16000","14000","-2000","0"'));
assert(csvReport.includes(close.check));
const closeBrowser = await chromium.launch();
try {
  const context = await closeBrowser.newContext({ baseURL: origin });
  const name = "ledgerwell_session";
  await context.addCookies([{ name, value: reviewer.cookie.slice(name.length + 1), url: origin }]);
  const page = await context.newPage();
  await page.goto("/");
  await page.getByRole("button", { name: "Receivables", exact: true }).click();
  await page.getByLabel("As of", { exact: true }).fill("2027-04-30");
  await page.getByRole("button", { name: "Show aging", exact: true }).click();
  const receivable = page.getByRole("region", { name: "Aging results" }).getByRole("listitem").filter({
    has: page.getByText("Fictional Orchid Workshop · ORCHID-300", { exact: true }),
  });
  await expect(receivable.getByText(/\$75\.00 outstanding/)).toBeVisible();
  await page.goto("/#statements/" + close.first);
  const report = page.getByRole("heading", { name: "Saved reconciliation report" });
  await expect(report).toBeVisible();
  await expect(page.getByRole("link", { name: "Fictional check in transit" })).toHaveAttribute("href", "#journals/" + close.check);
  const downloaded = page.waitForEvent("download");
  await page.getByRole("link", { name: "Download CSV" }).click();
  assert.equal((await downloaded).suggestedFilename(), "reconciliation.csv");
} finally {
  await closeBrowser.close();
}
console.log("Reconciliation discrepancy blocked without a saved report or audit event. Saved close, next-period clearing, private export and as-of journal drill-down passed.");

const manualFixtures = await manualStatementFixtures(call, { controller, preparer, reviewer });
// The hosted setup admits one company. Seed a second one only in CI's disposable database.
const otherBooks = new pg.Client({ connectionString, connectionTimeoutMillis: 5000, statement_timeout: 5000 });
const foreignWorkspace = randomUUID();
const foreignJournal = randomUUID();
const foreignPreparer = randomUUID();
const foreignReviewer = randomUUID();
const [bankFixture] = manualFixtures;
await otherBooks.connect();
try {
  await otherBooks.query("insert into workspaces (id,name) values ($1,'Fictional Other Company')", [foreignWorkspace]);
  await otherBooks.query(`insert into members (workspace_id,uid,email,role) values
    ($1,$2,'preparer@other.example','preparer'),($1,$3,'reviewer@other.example','reviewer')`,
  [foreignWorkspace, foreignPreparer, foreignReviewer]);
  await otherBooks.query(`insert into accounts (workspace_id,code,name,kind,bank_account) values
    ($1,$2,'Other operating cash','asset',true),($1,'6107','Other processing fees','expense',false)`,
  [foreignWorkspace, bankFixture.account]);
  await otherBooks.query(`insert into journals (workspace_id,id,book_date,memo,created_by,posted_by,posted_at)
    values ($1,$2,'2027-06-16','Other company cash fixture',$3,$4,now())`,
  [foreignWorkspace, foreignJournal, foreignPreparer, foreignReviewer]);
  await otherBooks.query(`insert into journal_lines (workspace_id,journal_id,line_no,account_code,amount_cents)
    values ($1,$2,1,$3,$4::bigint),($1,$2,2,'6107',-($4::bigint))`,
  [foreignWorkspace, foreignJournal, bankFixture.account, Number(bankFixture.fee) * 100]);
} finally {
  await otherBooks.end();
}
await call("journal?id=" + foreignJournal, { actor: preparer, status: 404 });
const manualPhone = process.env.NEANDER_CERTIFICATION_BROWSER_PROFILE === "iphone-webkit";
const manualBrowser = await (manualPhone ? webkit : chromium).launch();
try {
  // Axe opens a second page in this context.
  const context = await manualBrowser.newContext({ baseURL: origin, ...(manualPhone ? devices["iPhone SE (3rd gen)"] : {}) });
  const page = await context.newPage();
  await page.goto("/");
  await manualStatementJourneys(page, (name, result) => {
    assert.equal(result, true, name);
    console.log(`Verified ${name}.`);
  }, manualFixtures, preparer.cookie, reviewer.cookie);
  const exclusions = await statementExclusionFixture(call, { controller, preparer, reviewer });
  await statementExclusionJourney(page, (name, result) => {
    assert.equal(result, true, name);
    console.log(name);
  }, exclusions, preparer.cookie, reviewer.cookie);
  const importDb = new pg.Client({ connectionString, connectionTimeoutMillis: 5000, statement_timeout: 5000 });
  await importDb.connect();
  try {
    const { rows } = await importDb.query(`
      select s.account_code, s.starts_on::text, count(a.id)::int as imports
      from bank_statements s left join audit_events a
        on a.workspace_id=s.workspace_id and a.target=s.id::text and a.action='statement.imported'
      where s.workspace_id=$1 and s.account_code in ('1024', '1054', '2016')
      group by s.account_code, s.starts_on order by s.account_code, s.starts_on`, [workspaceId]);
    assert.deepEqual(rows, [
      { account_code: "1024", starts_on: "2027-06-01", imports: 1 },
      { account_code: "1054", starts_on: "2027-05-01", imports: 1 },
      { account_code: "1054", starts_on: "2027-06-01", imports: 1 },
      { account_code: "2016", starts_on: "2027-06-01", imports: 1 },
    ]);
  } finally {
    await importDb.end();
  }
  const bankRules = await bankRuleFixtures(call, { controller, preparer, reviewer });
  await bankRuleJourney(page, (name, result) => assert.equal(result, true, name), bankRules, controller.cookie, preparer.cookie);
  console.log("Saved Bank Rule reused across two CSV statement periods with visible discrepancies, ambiguity and separate approval.");
  const suggestions = await suggestedMatchFixture(call, { controller, preparer, reviewer });
  const suggestionDb = new pg.Client({ connectionString, connectionTimeoutMillis: 5000, statement_timeout: 5000 });
  await suggestionDb.connect();
  try {
    await suggestedMatchJourney(page, (name, result) => {
      assert.equal(result, true, name);
      console.log(name);
    }, suggestions, preparer.cookie, reviewer.cookie, async id => {
      const { rows: [row] } = await suggestionDb.query(
        "select count(*)::int as total from audit_events where workspace_id=$1 and (target=$2 or target like $2 || '/%')",
        [workspaceId, id]);
      return row.total;
    });
  } finally {
    await suggestionDb.end();
  }
  await achBatchJourney(page, (name, result) => {
    assert.equal(result, true, name);
    console.log(name);
  }, browser => checkHostedAch(call, { controller, preparer, reviewer }, browser), preparer.cookie, reviewer.cookie);
  await structuredBillJourney(page, (name, result) => assert.equal(result, true, name),
    save => checkStructuredBills(call, { controller, preparer, reviewer }, save), preparer.cookie, reviewer.cookie);
  if (!manualPhone) {
    await page.setViewportSize({ width: 375, height: 812 });
    await structuredBillJourney(page, (name, result) => assert.equal(result, true, name),
      save => checkStructuredBills(call, { controller, preparer, reviewer }, save), preparer.cookie, reviewer.cookie);
  }
  console.log("Structured bills reused a supplier, balanced two expense lines, required independent posting, and aged from invoice terms.");
  await journalCsvBrowserJourney(page, (name, passed) => assert(passed, name),
    browser => checkJournalCsvImport(call, { preparer, reviewer }, browser), preparer.cookie, async () => {
      const { violations } = await new AxeBuilder({ page }).include("form:has(#journal-file)")
        .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
      assert.deepEqual(violations.map(violation => violation.id), [], "Journal CSV form accessibility");
    });
  console.log("Journal CSV download round-tripped as a Preparer draft, unbalanced rows were rejected, and a separate Reviewer posted the valid batch.");
  for (const viewport of [{ width: 1440, height: 900 }, { width: 375, height: 812 }]) {
    await page.setViewportSize(viewport);
    await manualJournalJourney(page, (name, result) => assert.equal(result, true, name),
      `Manual journal at ${viewport.width}px`, preparer.cookie, reviewer.cookie);
  }
  console.log("Manual journal validation, running totals, saved debit and credit columns, and separate reviewer posting passed at desktop and phone widths.");
  const corrected = await invoiceDraftJourney(page, (name, result) => {
    assert.equal(result, true, name);
    console.log(name);
  }, browser => checkInvoiceDraftCorrection(call, { preparer, reviewer }, browser), preparer.cookie, reviewer.cookie);
  const invoiceDb = new pg.Client({ connectionString, connectionTimeoutMillis: 5000, statement_timeout: 5000 });
  await invoiceDb.connect();
  try {
    const { rows } = await invoiceDb.query(
      "select action,actor from audit_events where workspace_id=$1 and target=$2 order by id", [workspaceId, corrected]);
    assert.deepEqual(rows, [
      { action: "journal.drafted", actor: preparerId },
      { action: "invoice.draft_updated", actor: preparerId },
      { action: "journal.posted", actor: reviewerId },
    ]);
  } finally {
    await invoiceDb.end();
  }
  console.log("Invoice draft correction retained its creation audit, recorded one correction, and preserved separate posting.");
  const { locations, reportQuery, foreignDraft, date } = await storeLocationJourney(page, (name, result) => {
    assert.equal(result, true, name);
    console.log(name);
  }, browser => checkStoreLocations(call, { controller, preparer, reviewer }, browser), {
    controllerCookie: controller.cookie, preparerCookie: preparer.cookie, reviewerCookie: reviewer.cookie,
  }, async (screen, selector) => {
    const { violations } = await new AxeBuilder({ page: screen }).include(selector)
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
    assert.deepEqual(violations.map(({ id, nodes }) => ({ id, targets: nodes.map(node => node.target) })), []);
  });
  const foreignWorkspace = randomUUID();
  const foreignLocation = randomUUID();
  const foreignJournal = randomUUID();
  const isolationDb = new pg.Client({ connectionString, connectionTimeoutMillis: 5000, statement_timeout: 5000 });
  await isolationDb.connect();
  try {
    await isolationDb.query("insert into workspaces (id,name) values ($1,'Fictional other company')", [foreignWorkspace]);
    await isolationDb.query(`insert into store_locations (workspace_id,id,name)
      values ($1,$2,'Private store'),($1,$3,'Private store with a shared location ID')`, [foreignWorkspace, foreignLocation, locations[0].id]);
    await isolationDb.query(`insert into members (workspace_id,uid,email,role)
      values ($1,'foreign-preparer','foreign-preparer@ledgerwell.example','preparer'),
        ($1,'foreign-reviewer','foreign-reviewer@ledgerwell.example','reviewer')`, [foreignWorkspace]);
    await isolationDb.query(`insert into accounts (workspace_id,code,name,kind)
      values ($1,'1150','Card clearing','asset'),($1,'4000','Service revenue','income')`, [foreignWorkspace]);
    await isolationDb.query(`insert into journals (workspace_id,id,book_date,memo,created_by,posted_by,posted_at,location_id)
      values ($1,$2,$3,'Private card sale','foreign-preparer','foreign-reviewer',now(),$4)`, [foreignWorkspace, foreignJournal, date, locations[0].id]);
    await isolationDb.query(`insert into journal_lines (workspace_id,journal_id,line_no,account_code,amount_cents)
      values ($1,$2,1,'1150',99900),($1,$2,2,'4000',-99900)`, [foreignWorkspace, foreignJournal]);
    assert.deepEqual(await call("store-locations", { actor: reviewer }), locations);
    assert(!(await call("journals", { actor: reviewer })).some(entry => entry.id === foreignJournal));
    await call("journal?id=" + foreignJournal, { actor: reviewer, status: 404 });
    await call("draft", { actor: preparer, data: { ...foreignDraft, id: randomUUID(), location: foreignLocation }, status: 400 });
    await call(reportQuery + "&location=" + foreignLocation, { actor: reviewer, status: 404 });
    assert.equal((await call(reportQuery + "&location=" + locations[0].id, { actor: reviewer })).netIncome, "10000");
    await call("store-locations", { actor: departmentReader, status: 403 });
    await call(reportQuery + "&location=" + locations[0].id, { actor: departmentReader, status: 403 });
  } finally {
    await isolationDb.end();
  }
  console.log("Store locations and location totals stayed isolated from a second fictional company.");
  const check = (name, result) => assert.equal(result, true, name);
  const { id, ownerId } = await checkOpeningBalances(call, { controller, preparer, reviewer }, fixture =>
    openingBalanceJourney(page, check, fixture, controller.cookie, preparer.cookie, async dialog => {
      const original = page.viewportSize();
      const selector = dialog ?? ".at-framework__object-collection";
      const target = page.locator(selector);
      for (const viewport of [{ width: 375, height: 812 }, { width: 1440, height: 900 }]) {
        await page.setViewportSize(viewport);
        const fits = await target.evaluate(element => element.scrollWidth <= element.clientWidth + 1
          && document.documentElement.scrollWidth <= innerWidth + 1);
        assert.ok(fits, "Opening balances fit viewport " + viewport.width);
        for (const dark of [false, true]) {
          await target.evaluate(async (element, dark) => {
            document.documentElement.classList.toggle("dark", dark);
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            const transitions = element.getAnimations({ subtree: true }).filter(animation =>
              animation.playState === "running" && Number.isFinite(animation.effect?.getComputedTiming().endTime));
            await Promise.allSettled(transitions.map(animation => animation.finished));
          }, dark);
          const { violations } = await new AxeBuilder({ page }).include(selector)
            .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
          assert.deepEqual(violations.map(({ id, nodes }) =>
            [id, nodes.map(node => ({ target: node.target, summary: node.failureSummary }))]), [],
            `Opening balances accessibility (${dialog ? "dialog" : "chart"}, ${viewport.width}px, ${dark ? "dark" : "light"})`);
        }
        await page.evaluate(() => document.documentElement.classList.remove("dark"));
      }
      if (original) await page.setViewportSize(original);
    }));
  const auditDb = new pg.Client({ connectionString, connectionTimeoutMillis: 5000, statement_timeout: 5000 });
  await auditDb.connect();
  try {
    const { rows } = await auditDb.query(
      "select action,actor from audit_events where workspace_id=$1 and target=$2 order by id",
      [workspaceId, id],
    );
    assert.deepEqual(rows, [
      { action: "journal.opening_balance_drafted", actor: ownerId },
      { action: "journal.posted", actor: reviewerId },
    ]);
  } finally {
    await auditDb.end();
  }
  console.log("Grouped chart and dated opening balances passed controller authorization, independent posting, audit and reporting checks.");
} finally {
  await manualBrowser.close();
}

const achDate = "2027-07-12";
const achAsOf = "2027-07-31";
const achCustomer = "Fictional ACH Customer";
const achBank = "1044";
await call("account", { actor: controller, data: { code: achBank, name: "Fictional ACH bank", kind: "asset", bankAccount: true }, status: 201 });
async function achInvoice(reference, amount, counterparty = achCustomer) {
  const id = randomUUID();
  await create("open-item", { id, kind: "receivable", counterparty, reference, account: "4000",
    date: "2027-07-01", due: "2027-07-31", amount });
  await postInvoiceFixture(call, reviewer, id);
  return { item: id, amount };
}
const firstAch = await achInvoice("ACH-100", "100.00");
const longReference = "ACH-150-" + "REFERENCE".repeat(7);
const secondAch = await achInvoice(longReference, "150.00");
const otherAch = await achInvoice("ACH-OTHER", "300.00", "Different fictional customer");
const achInput = { id: randomUUID(), account: achBank, date: achDate, allocations: [firstAch, secondAch] };
await create("batch-ach", { ...achInput, allocations: [firstAch, otherAch] }, 400);
await create("batch-ach", { ...achInput, allocations: [firstAch, firstAch] }, 400);
await create("batch-ach", { ...achInput, allocations: [{ ...firstAch, amount: "101" }, secondAch] }, 409);

await create("batch-ach", achInput);
await create("batch-ach", { ...achInput, allocations: [secondAch, firstAch] });
await create("batch-ach", { ...achInput, allocations: [firstAch, { ...secondAch, amount: "149" }] }, 409);
await create("batch-ach", { ...achInput, id: randomUUID() }, 409);
await call("post", { actor: preparer, data: { id: achInput.id }, status: 403 });
await call("reject", { actor: reviewer, data: { id: achInput.id } });
await call("post", { actor: reviewer, data: { id: achInput.id }, status: 409 });

const achBrowser = await (manualPhone ? webkit : chromium).launch();
try {
  const context = await achBrowser.newContext({ baseURL: origin, ...(manualPhone ? devices["iPhone SE (3rd gen)"] : {}) });
  const cookieName = "ledgerwell_session";
  await context.addCookies([{ name: cookieName, value: preparer.cookie.slice(cookieName.length + 1), url: origin }]);
  const page = await context.newPage();
  await page.goto("/");
  const nav = page.getByRole("button", { name: "Open navigation", exact: true });
  const receivables = page.getByRole("button", { name: "Receivables", exact: true });
  await nav.or(receivables).first().waitFor();
  if (await nav.isVisible()) await nav.click();
  await receivables.click();
  await page.getByLabel("As of", { exact: true }).fill(achAsOf);
  await page.getByRole("button", { name: "Show aging", exact: true }).click();
  await page.getByText("Record batch ACH", { exact: true }).click();
  await page.getByRole("combobox", { name: "Customer", exact: true }).click();
  const customerOption = page.getByRole("option", { name: achCustomer, exact: true });
  await expect.poll(async () => (await customerOption.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
  await customerOption.click();
  await page.getByLabel("ACH date", { exact: true }).fill(achDate);
  await page.getByRole("combobox", { name: "Account", exact: true }).click();
  const bankOption = page.getByRole("option", { name: /Fictional ACH bank/ });
  await expect.poll(async () => (await bankOption.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
  await bankOption.click();
  await page.getByLabel(/ACH-100/).fill(firstAch.amount);
  await expect(page.getByRole("button", { name: "Save ACH draft", exact: true })).toBeDisabled();
  await expect(page.getByText("Enter amounts for 2–20 invoices.")).toBeVisible();
  await page.getByLabel(/ACH-150/).fill(secondAch.amount);
  await expect(page.getByText("Enter amounts for 2–20 invoices.")).toHaveCount(0);
  await expect(page.getByText("ACH total $250.00", { exact: true })).toBeVisible();
  assert(await page.getByLabel(/ACH-150/).evaluate(input => {
    const { left, right, height } = input.getBoundingClientRect();
    return left >= 0 && right <= innerWidth && height >= 44;
  }), "Long references leave the allocation field within the viewport and tappable");
  let saves = 0;
  page.on("request", request => {
    if (request.method() === "POST" && new URL(request.url()).pathname.endsWith("/batch-ach")) saves++;
  });
  await page.route("**/api/ledger/journals", route => route.fulfill({ status: 503, json: { message: "Simulated refresh failure" } }), { times: 1 });
  await page.getByRole("button", { name: "Save ACH draft", exact: true }).click();
  const draftLink = page.getByRole("link", { name: "Open ACH draft", exact: true });
  await expect(page.getByText("ACH draft saved. A reviewer must post it.")).toBeVisible();
  await expect(page.getByText("The journal list could not refresh.")).toBeVisible();
  await expect(draftLink).toBeVisible();
  await expect(page.getByRole("button", { name: "Save ACH draft", exact: true })).toBeDisabled();
  await page.getByRole("button", { name: "Retry journal refresh" }).click();
  await expect(page.getByText("The journal list could not refresh.")).toHaveCount(0);
  assert.equal(saves, 1, "Refreshing a saved draft must not submit another payment");
  const id = (await draftLink.getAttribute("href")).split("/").at(-1);
  const july = () => call("open-items?date=" + achAsOf, { actor: reviewer });
  assert.equal((await july()).find(item => item.id === firstAch.item).outstanding_cents, "10000");
  await post(id);
  const earlier = await call("open-items?date=2027-07-11", { actor: reviewer });
  assert.equal(earlier.find(item => item.id === firstAch.item).outstanding_cents, "10000");
  const outstanding = await july();
  assert.deepEqual([firstAch, secondAch, otherAch].map(({ item }) => outstanding.find(row => row.id === item).outstanding_cents), ["0", "0", "30000"]);
  const journal = (await call("journals", { actor: reviewer })).find(row => row.id === id);
  assert.deepEqual(journal.lines.filter(line => line.account === achBank).map(line => line.cents), ["25000"]);
  const statementId = randomUUID();
  await create("bank-import", { id: statementId, account: achBank, start: "2027-07-01", end: achAsOf,
    opening: "0.00", closing: "250.00", csv: "reference,date,description,amount\nach-1,2027-07-12,Fictional ACH receipt,250.00" });
  const candidates = await call("bank-candidates?id=" + statementId + "&reference=ach-1", { actor: preparer });
  const bankLine = candidates.find(candidate => candidate.id === id);
  assert.ok(bankLine, "The ACH receipt offers exactly one cash line for the imported amount");
  await create("bank-match", { id: statementId, reference: "ach-1", journal: id, line: bankLine.line_no }, 200);
  const matched = await readBank(statementId);
  assert.equal(matched.lines[0].journal_id, id);
  await approveBank(statementId, matched.matchRevision);
  assert.equal((await call("reconciliation-report?id=" + statementId, { actor: reviewer })).unexplained, "0");

  const newerRows = ["reference,date,memo,account,amount"];
  for (let i = 0; i < 200; i++) {
    const ref = `newer-than-ach-${i}`;
    newerRows.push(`${ref},2027-08-01,Fictional newer journal,5000,1.00`, `${ref},2027-08-01,Fictional newer journal,1000,-1.00`);
  }
  await create("batch-import", { id: randomUUID(), source: "Fictional journal link fixture", csv: newerRows.join("\n") });
  assert(!(await call("journals", { actor: reviewer })).some(row => row.id === id), "ACH is outside the latest journal list");
  await call("journal?id=" + id, { status: 401 });
  await call("journal?id=" + id, { actor: departmentReader, status: 403 });
  await call("journal?id=" + randomUUID(), { actor: reviewer, status: 404 });
  await page.goto("/#journals/" + id);
  await page.reload();
  for (const [invoice, reference] of [[firstAch, "ACH-100"], [secondAch, longReference]]) {
    await expect(page.getByRole("link", { name: reference, exact: true })).toHaveAttribute("href", "#journals/" + invoice.item);
  }
  await page.getByRole("link", { name: longReference, exact: true }).click();
  await expect(page.getByRole("region", { name: "Record details" }).getByTitle(new RegExp(longReference))).toBeVisible();
  console.log("One $250 ACH cash posting, two invoice allocations, unchanged as-of aging, separate review, safe retries, older journal links, and CSV bank match passed.");
} finally {
  await achBrowser.close();
}

const receiptsBrowser = await (manualPhone ? webkit : chromium).launch();
try {
  const context = await receiptsBrowser.newContext({ baseURL: origin, viewport: { width: 1440, height: 900 },
    ...(manualPhone ? devices["iPhone SE (3rd gen)"] : {}) });
  const page = await context.newPage();
  await page.goto("/");
  const receipts = await receiptsJourney(page, (name, result) => assert.equal(result, true, name),
    callbacks => checkUnappliedReceipts(call, { controller, preparer, reviewer }, {
      first: "2028-01-31", second: "2028-02-29", lockedThrough: oct, ...callbacks,
    }), preparer.cookie, reviewer.cookie, async allocationId => {
      const fixtureDb = new pg.Client({ connectionString, connectionTimeoutMillis: 5000, statement_timeout: 5000 });
      await fixtureDb.connect();
      try {
        const removed = await fixtureDb.query("delete from journal_lines where workspace_id=$1 and journal_id=$2",
          [workspaceId, allocationId]);
        assert.equal(removed.rowCount, 2, "Remove only the fictional allocation's posting in the isolated CI database");
        const journal = await call("journal?id=" + allocationId, { actor: reviewer });
        assert.deepEqual(journal.lines, []);
        assert.equal(journal.posted_by, reviewerId);
        assert.ok(journal.receipt_allocation);
      } finally {
        await fixtureDb.end();
      }
    });
  for (const viewport of [{ width: 1440, height: 900 }, { width: 375, height: 812 }]) {
    await page.setViewportSize(viewport);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "Receivables fits the viewport");
    const scan = await new AxeBuilder({ page }).include('[aria-labelledby="receivables-tie-out-heading"]')
      .withTags(["wcag2a", "wcag2aa"]).analyze();
    assert.deepEqual(scan.violations.map(violation => violation.id), [], "Receivables tie-out accessibility");
  }
  const source = receipts.adjustment.id;
  const fixture = new pg.Client({ connectionString, connectionTimeoutMillis: 5000, statement_timeout: 5000 });
  await fixture.connect();
  try {
    const removed = await fixture.query("delete from journal_lines where workspace_id=$1 and journal_id=$2", [workspaceId, source]);
    assert.equal(removed.rowCount, 2);
    await page.evaluate(id => { window.location.hash = "journals/" + id; }, source);
    const detail = page.getByRole("region", { name: "Record details" });
    await detail.getByText("No ledger lines are recorded for this journal.", { exact: true }).waitFor();
    assert.equal(await detail.getByRole("button", { name: "Save reversal draft" }).count(), 0);
    const id = randomUUID();
    await call("reverse", { actor: controller, data: { id, source, date: receipts.exceptionDate }, status: 409 });
    const draft = await fixture.query("select id from journals where workspace_id=$1 and (id=$2 or reverses=$3)", [workspaceId, id, source]);
    assert.equal(draft.rowCount, 0, "Missing posting cannot leave an unreviewable reversal draft");
  } finally {
    await fixture.end();
  }
  console.log("Reviewed customer receipt, two-period receivables tie-out, idempotent allocation, locked period, and unmatched ledger adjustment passed.");
} finally {
  await receiptsBrowser.close();
}
