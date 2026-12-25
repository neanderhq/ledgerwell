import assert from "node:assert/strict";
import { text } from "node:stream/consumers";

export async function payoutBrowserJourney(page, check, { statement, first, second, fee, cash }) {
  const ok = (name, condition) => {
    check(name, Boolean(condition));
    assert(condition, name);
  };
  const statementRoute = "/#statements/" + statement;
  await page.goto(statementRoute);
  const row = page.getByRole("listitem").filter({ has: page.getByText("Processor settlement", { exact: true }) });
  await row.getByRole("button", { name: "Group card processor payout", exact: true }).click();
  await row.getByRole("combobox", { name: "Posted cash deposit" }).click();
  await page.getByRole("option", { name: /Settled card payout/ }).click();
  for (const name of ["First card sale", "Different card sale", "Card processing fee"]) {
    await row.getByRole("checkbox", { name: new RegExp(name) }).check();
  }
  const totals = row.locator('[aria-label="Payout totals"]');
  await totals.getByText("$10.00", { exact: true }).waitFor();
  const confirm = row.getByRole("button", { name: "Confirm grouped payout" });
  ok("mismatched-payout-cannot-confirm", !(await confirm.isEnabled()));
  await row.getByRole("checkbox", { name: /Different card sale/ }).uncheck();
  await row.getByRole("checkbox", { name: /Second card sale/ }).check();
  await totals.getByText("$0.00", { exact: true }).waitFor();
  for (const amount of ["$250.00", "$5.00", "$245.00"]) {
    assert(await totals.getByText(amount, { exact: true }).isVisible(), "Payout preview amount " + amount);
  }
  ok("gross-fee-net-preview", await confirm.isEnabled());
  await confirm.click();
  await row.getByRole("link", { name: "Settled card payout" }).waitFor();
  await page.reload();
  const links = row.getByRole("list", { name: "Matched payout components" });
  await links.getByRole("link", { name: "Card processing fee" }).waitFor();
  for (const [name, id] of [["First card sale", first], ["Second card sale", second], ["Card processing fee", fee]]) {
    assert.equal(await links.getByRole("link", { name }).getAttribute("href"), "#journals/" + id);
  }
  ok("cash-and-three-source-links-persist", await row.getByRole("link", { name: "Settled card payout" }).getAttribute("href") === "#journals/" + cash);
  ok("payout-layout-fits-viewport", await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await links.getByRole("link", { name: "Card processing fee" }).click();
  const journal = page.getByRole("region", { name: "Record details" });
  await journal.getByText("Card processing fee", { exact: true }).waitFor();
  const feeRow = journal.getByRole("row").filter({ has: page.getByRole("cell", { name: "Processing fees", exact: true }) });
  await feeRow.getByRole("cell", { name: "$5.00", exact: true }).waitFor();
  ok("fee-journal-drilldown", new URL(page.url()).hash === "#journals/" + fee);
}

async function asActor(page, cookie, path) {
  const origin = new URL(page.url()).origin;
  const [name, ...value] = cookie.split("=");
  await page.context().addCookies([{ name, value: value.join("="), url: origin }]);
  await page.goto(path);
  await page.reload();
}

export async function singleReceiptPayoutJourney(page, check, runSingleReceipt, preparerCookie) {
  const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
  await runSingleReceipt({
    saveReceipt: async ({ invoice, date, through }) => {
      await asActor(page, preparerCookie, "/");
      const navigation = page.getByRole("button", { name: "Open navigation", exact: true });
      const receivables = page.getByRole("button", { name: "Receivables", exact: true });
      await navigation.or(receivables).first().waitFor();
      if (await navigation.isVisible()) await navigation.click();
      await receivables.click();
      await page.getByLabel("As of", { exact: true }).fill(through);
      await page.getByRole("button", { name: "Show aging", exact: true }).click();
      const invoiceRow = page.getByRole("listitem").filter({ hasText: invoice.reference });
      await invoiceRow.getByRole("button", { name: "Record settlement", exact: true }).press("Enter");
      const settlement = page.getByRole("region", { name: invoice.reference + " · " + invoice.counterparty });
      await settlement.getByRole("heading").and(page.locator(":focus")).waitFor();
      await settlement.getByRole("combobox", { name: "Settlement type" }).click();
      await page.getByRole("option", { name: "Card payment to clearing", exact: true }).click();
      await settlement.getByRole("combobox", { name: "Card clearing account" }).click();
      await page.getByRole("option", { name: "1150 · Card clearing", exact: true }).click();
      await settlement.getByLabel("Settlement date").fill(date);
      await settlement.getByLabel("Amount (USD)").fill(invoice.amount);
      assert(await fits(), "Card receipt form fits the viewport");
      const saved = page.waitForResponse(response =>
        new URL(response.url()).pathname === "/api/ledger/settlement" && response.request().method() === "POST");
      await settlement.getByRole("button", { name: "Save settlement draft" }).click();
      const response = await saved;
      assert.equal(response.status(), 201);
      const { kind, method, account, item } = response.request().postDataJSON();
      assert.deepEqual({ kind, method, account, item }, {
        kind: "payment", method: "card", account: "1150", item: invoice.id,
      });
      await settlement.waitFor({ state: "hidden" });
      check("invoice-card-receipt-saved-to-clearing", true);
      return (await response.json()).id;
    },
    reviewMatch: async ({ statement, receipt, invoice, cash, fee }) => {
      const statementRoute = "/#statements/" + statement;
      await page.goto(statementRoute);
      // The API imported this statement after the browser loaded its workspace.
      await page.reload();
      const row = page.getByRole("list", { name: "Statement transactions" }).getByRole("listitem")
        .filter({ has: page.getByText("Single invoice payout", { exact: true }) });
      await row.waitFor();
      await row.getByRole("button", { name: "Group card processor payout", exact: true }).click();
      await row.getByRole("combobox", { name: "Posted cash deposit" }).click();
      await page.getByRole("option", { name: /Single receipt net deposit/ }).click();
      await row.getByRole("checkbox", { name: new RegExp("Payment for " + invoice.reference) }).check();
      const wrongFee = row.getByRole("checkbox", { name: /Mismatched receipt fee/ });
      await wrongFee.check();
      const totals = row.locator('[aria-label="Payout totals"]');
      const difference = totals.getByText("Difference", { exact: true }).locator("..");
      const confirm = row.getByRole("button", { name: "Confirm grouped payout" });
      await difference.getByText("−$5.00", { exact: true }).waitFor();
      assert.equal(await confirm.isEnabled(), false);
      check("single-receipt-mismatch-blocks-confirmation", true);
      await wrongFee.uncheck();
      await row.getByRole("checkbox", { name: /Single receipt processing fee/ }).check();
      await difference.getByText("$0.00", { exact: true }).waitFor();
      for (const amount of ["$2,500.00", "$75.00", "$2,425.00"]) {
        assert(await totals.getByText(amount, { exact: true }).isVisible(), "Single receipt payout amount " + amount);
      }
      await confirm.and(page.locator(":enabled")).waitFor();
      await confirm.press("Enter");
      const deposit = row.getByRole("link", { name: "Single receipt net deposit", exact: true });
      await deposit.waitFor();
      await page.reload();
      await deposit.waitFor();
      await difference.getByText("$0.00", { exact: true }).waitFor();
      const links = row.getByRole("list", { name: "Matched payout components" });
      const receiptLink = links.getByRole("link", { name: "Payment for " + invoice.reference, exact: true });
      const feeLink = links.getByRole("link", { name: "Single receipt processing fee", exact: true });
      assert.equal(await deposit.getAttribute("href"), "#journals/" + cash);
      assert.equal(await receiptLink.getAttribute("href"), "#journals/" + receipt);
      assert.equal(await feeLink.getAttribute("href"), "#journals/" + fee);
      assert(await fits(), "Single receipt payout fits the viewport");
      await feeLink.click();
      const journal = page.getByRole("region", { name: "Record details" });
      await journal.getByText("Single receipt processing fee", { exact: true }).waitFor();
      await journal.getByRole("row").filter({ has: page.getByRole("cell", { name: "Processing fees", exact: true }) })
        .getByRole("cell", { name: "$75.00", exact: true }).waitFor();
      await page.goto(statementRoute);
      await receiptLink.click();
      const invoiceLink = journal.getByRole("link", { name: invoice.reference, exact: true });
      assert.equal(await invoiceLink.getAttribute("href"), "#journals/" + invoice.id);
      await invoiceLink.click();
      await journal.getByText("Invoice " + invoice.reference + " · " + invoice.counterparty, { exact: true }).waitFor();
      check("single-receipt-zero-difference-and-links-persist", true);
    },
  });
  check("single-receipt-rejects-unposted-and-reused-rematch", true);
}

export async function manualJournalJourney(page, check, memo, preparerCookie, reviewerCookie) {
  await asActor(page, preparerCookie, "/");
  const navigation = page.getByRole("button", { name: "Open navigation", exact: true });
  const create = page.getByRole("button", { name: "New journal", exact: true });
  await navigation.or(create).first().waitFor();
  if (await navigation.isVisible()) await navigation.click();
  await create.click();
  await page.getByLabel("Journal date").fill("2027-12-01");
  await page.getByLabel("Memo").fill(memo);
  for (const [line, account] of [[1, "1000 · Operating cash"], [2, "3000 · Contributed capital"]]) {
    await page.getByRole("combobox", { name: "Account " + line, exact: true }).click();
    await page.getByRole("option", { name: account, exact: true }).click();
  }

  const debit = page.getByLabel("Debit 1", { exact: true });
  const credit = page.getByLabel("Credit 2", { exact: true });
  const otherCredit = page.getByLabel("Credit 1", { exact: true });
  const save = page.getByRole("button", { name: "Save draft", exact: true });
  const totals = page.getByRole("region", { name: "Journal totals" });
  const expectTotal = (region, label, value) =>
    region.getByText(label, { exact: true }).locator("..").getByText(value, { exact: true }).waitFor();
  const isLedgerPost = (request, action) => {
    const url = new URL(request.url());
    return url.origin === new URL(page.url()).origin &&
      url.pathname === "/api/ledger/" + action && request.method() === "POST";
  };
  const expectRejectedSave = async (error, assertion) => {
    let draftRequests = 0;
    const onRequest = request => {
      if (isLedgerPost(request, "draft")) draftRequests += 1;
    };
    page.on("request", onRequest);
    try {
      await save.click();
      await error.waitFor();
      await save.and(page.locator(":enabled")).waitFor();
      assert.equal(draftRequests, 0, assertion);
      check(assertion, true);
    } finally {
      page.off("request", onRequest);
    }
  };

  await debit.fill("25.00");
  await credit.fill("24.00");
  await expectTotal(totals, "Total debits", "$25.00");
  await expectTotal(totals, "Total credits", "$24.00");
  await expectTotal(totals, "Difference", "$1.00");
  await expectRejectedSave(page.getByRole("alert").filter({ hasText: "Debits and credits must balance." }),
    "manual-journal-unbalanced-save-sends-no-request");

  // Dropping the extra credit would leave an otherwise balanced journal.
  await credit.fill("25.00");
  await otherCredit.fill("1.00");
  await expectRejectedSave(page.getByText("Line 1. Enter either a debit or a credit on this line.", { exact: true }),
    "manual-journal-two-sided-save-sends-no-request");
  await otherCredit.clear();
  await credit.clear();
  await page.getByText("Line 2. Enter a debit or credit on this line.", { exact: true }).waitFor();
  for (const invalid of ["-25.00", "24.001"]) {
    await credit.fill(invalid);
    await page.getByText(/^Line 2\. Enter a positive amount/).waitFor();
    assert.equal(await credit.getAttribute("aria-invalid"), "true");
  }
  await credit.fill("0.00");
  await page.getByText("Line 2. Enter an amount greater than zero.", { exact: true }).waitFor();
  check("manual-journal-invalid-lines-identified", true);

  await credit.fill("25.00");
  await expectTotal(totals, "Difference", "$0.00");
  await totals.getByText("Debits and credits balance.", { exact: true }).waitFor();
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "Journal form fits the viewport");
  check("manual-journal-live-totals-and-zero-difference", true);

  const postResponse = action => page.waitForResponse(response => isLedgerPost(response.request(), action));
  const [saved] = await Promise.all([postResponse("draft"), save.click()]);
  assert.equal(saved.status(), 201);
  const { id } = await saved.json();
  await page.getByText("Draft saved. Ask a reviewer to post it.", { exact: true }).waitFor();
  const recordPath = "/#journals/" + id;
  await asActor(page, preparerCookie, recordPath);
  const details = page.getByRole("region", { name: memo + " record panel" });
  await details.getByText("Pending review", { exact: true }).first().waitFor();
  const post = details.getByRole("button", { name: "Post journal", exact: true });
  assert.equal(await post.count(), 0);
  await details.getByRole("columnheader", { name: "Debit", exact: true }).waitFor();
  await details.getByRole("columnheader", { name: "Credit", exact: true }).waitFor();
  const debitRow = details.getByRole("row").filter({ hasText: "Operating cash" });
  const creditRow = details.getByRole("row").filter({ hasText: "Contributed capital" });
  assert.deepEqual((await debitRow.getByRole("cell").allTextContents()).slice(-2), ["$25.00", "—"]);
  assert.deepEqual((await creditRow.getByRole("cell").allTextContents()).slice(-2), ["—", "$25.00"]);
  await expectTotal(details.getByRole("region", { name: "Journal totals" }), "Difference", "$0.00");
  check("manual-journal-draft-keeps-separate-columns", true);

  await asActor(page, reviewerCookie, recordPath);
  const [posted] = await Promise.all([postResponse("post"), post.click()]);
  assert.equal(posted.status(), 200);
  await details.getByText("Posted", { exact: true }).first().waitFor();
  await page.reload();
  await details.getByText("Posted", { exact: true }).first().waitFor();
  check("manual-journal-separate-reviewer-posts", true);
}

export async function storeLocationJourney(page, check, runStoreLocations, { controllerCookie, preparerCookie, reviewerCookie }, audit) {
  async function openPage(cookie, name) {
    await asActor(page, cookie, "/");
    const navigation = page.getByRole("button", { name: "Open navigation", exact: true });
    const target = page.getByRole("button", { name, exact: true });
    await navigation.or(target).first().waitFor();
    if (await navigation.isVisible()) await navigation.click();
    await target.click();
  }
  async function choose(field, option) {
    await page.getByRole("combobox", { name: field, exact: true }).click();
    await page.getByRole("option", { name: option, exact: true }).click();
  }
  async function submit(action, label, status, region = page) {
    const response = page.waitForResponse(reply => {
      const url = new URL(reply.url());
      return url.origin === new URL(page.url()).origin && url.pathname === `/api/ledger/${action}` && reply.request().method() === "POST";
    });
    await region.getByRole("button", { name: label, exact: true }).click();
    const reply = await response;
    assert.equal(reply.status(), status);
    return reply.json();
  }
  async function assertLayout(selector) {
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "Store location workflow fits the viewport");
    await audit?.(page, selector);
  }

  return runStoreLocations({
    async addLocation(name) {
      await openPage(controllerCookie, "New store location");
      await page.getByLabel("Store location name", { exact: true }).fill(name);
      const location = await submit("store-location", "Create store location", 201);
      await page.getByRole("status").filter({ hasText: "Store location created." }).waitFor();
      await assertLayout("form:has(#name)");
      check("controller-creates-store-location", true);
      return location;
    },
    async save({ date, memo, name, amount }) {
      await openPage(preparerCookie, "New journal");
      await page.getByLabel("Journal date", { exact: true }).fill(date);
      await page.getByLabel("Memo", { exact: true }).fill(memo);
      await choose("Store location", name);
      await choose("Account 1", "1150 · Card clearing");
      await choose("Account 2", "4000 · Service revenue");
      await page.locator("#department-1").click();
      await page.getByRole("option", { name: "Finance", exact: true }).click();
      await page.getByLabel("Debit 1", { exact: true }).fill(amount);
      await page.getByLabel("Credit 2", { exact: true }).fill(amount);
      await assertLayout("form:has(#location)");
      const { id } = await submit("draft", "Save draft", 201);
      await page.getByRole("status").filter({ hasText: "Draft saved. Ask a reviewer to post it." }).waitFor();
      check("preparer-tags-card-sale-draft", true);
      return id;
    },
    async post(id, { memo, name }) {
      const path = "/#journals/" + id;
      await asActor(page, reviewerCookie, path);
      const details = page.getByRole("region", { name: memo + " record panel" });
      await details.getByText(name, { exact: true }).waitFor();
      await submit("post", "Post journal", 200, details);
      await details.getByText("Posted", { exact: true }).first().waitFor();
      await page.reload();
      await details.getByText("Posted", { exact: true }).first().waitFor();
      await details.getByText(name, { exact: true }).waitFor();
      await assertLayout('[aria-label="Record details"]');
      check("independent-posting-retains-store-location", true);
    },
    async report({ name, amount }, date) {
      await openPage(reviewerCookie, "Financial statements");
      await page.getByLabel("Period start", { exact: true }).fill(date);
      await page.getByLabel("Period end", { exact: true }).fill(date);
      await choose("Store location", name);
      await page.getByRole("button", { name: "Run statements", exact: true }).click();
      const report = page.getByRole("region", { name: "Profit and loss", exact: true });
      await report.getByText(`${name} · ${date} to ${date}`, { exact: true }).waitFor();
      await report.getByRole("row", { name: /Net income/ }).getByText("$" + amount, { exact: true }).waitFor();
      await assertLayout('form:has(#location), [aria-label="Profit and loss"]');
      check("location-profit-and-loss-matches-card-sales", true);
    },
  });
}

async function openStatementImporter(page, account, preparerCookie) {
  await asActor(page, preparerCookie, "/");
  const openNavigation = page.getByRole("button", { name: "Open navigation", exact: true });
  const importStatement = page.getByRole("button", { name: "Import bank CSV", exact: true });
  await openNavigation.or(importStatement).first().waitFor();
  if (await openNavigation.isVisible()) await openNavigation.click();
  await importStatement.click();
  await page.getByRole("combobox", { name: "Bank or card account" }).click();
  await page.getByRole("option", { name: account, exact: true }).click();
}

async function previewStatementCsv(page, { start, end, opening, closing, name, buffer }) {
  for (const [label, value] of [
    ["Opening date", start], ["Closing date", end],
    ["Opening balance", opening], ["Closing balance", closing],
  ]) await page.getByLabel(label).fill(value);
  await page.getByLabel("Bank CSV").setInputFiles({ name, mimeType: "text/csv", buffer });
  await page.getByRole("button", { name: "Preview statement", exact: true }).click();
  await page.getByRole("region", { name: "Statement preview" }).waitFor();
}

async function openWorkspacePage(page, name) {
  const navigation = page.getByRole("button", { name: "Open navigation", exact: true });
  const destination = page.getByRole("button", { name, exact: true });
  await navigation.or(destination).first().waitFor();
  if (await navigation.isVisible()) await navigation.click();
  await destination.click();
}

async function saveReviewBill(page, date) {
  await openWorkspacePage(page, "New bill");
  await page.getByRole("combobox", { name: "Supplier", exact: true }).click();
  await page.getByRole("option", { name: "Add new supplier", exact: true }).click();
  for (const [label, value] of [
    ["New supplier name", "Fictional Office Supplies"], ["Bill reference", "REVIEW-HANDOFF"],
    ["Invoice date", date], ["GL posting date", date], ["Due date", date],
  ]) await page.getByLabel(label, { exact: true }).fill(value);
  const line = page.getByRole("group", { name: "Line 1", exact: true });
  await line.getByLabel("Amount (USD)", { exact: true }).fill("20.00");
  await line.getByRole("combobox", { name: "Account", exact: true }).click();
  await page.getByRole("option", { name: /^6100 ·/ }).click();
  await page.getByRole("button", { name: "Save bill draft", exact: true }).click();
  await page.getByText("Draft saved and pending review. Ask a separate reviewer to post the journal.", { exact: true }).waitFor();
  const journal = page.getByRole("link", { name: "Open bill journal", exact: true });
  const hash = await journal.getAttribute("href");
  assert.match(hash, /^#journals\/[0-9a-f-]{36}$/);
  await journal.click();
  await page.waitForURL(url => url.hash === hash);
  const record = page.getByRole("region", { name: "Record details" });
  await record.getByText(/Ask a separate reviewer/).waitFor();
  assert.equal(await record.getByRole("button", { name: "Post journal", exact: true }).count(), 0);
  await openWorkspacePage(page, "Payables");
  await page.getByLabel("As of", { exact: true }).fill(date);
  await page.getByRole("button", { name: "Show aging", exact: true }).click();
  const bill = page.getByRole("listitem").filter({ hasText: "REVIEW-HANDOFF" });
  await bill.getByText("Pending review · A separate reviewer must post the journal.").waitFor();
  const agingLink = bill.getByRole("link", { name: "Open bill journal", exact: true });
  assert.equal(await agingLink.getAttribute("href"), hash);
  await agingLink.click();
  await page.waitForURL(url => url.hash === hash);
  await record.getByText(/Ask a separate reviewer/).waitFor();
  return "/" + hash;
}

async function saveMatchingJournal(page, fixture, date) {
  await openWorkspacePage(page, "New journal");
  await page.getByLabel("Journal date", { exact: true }).fill(date);
  await page.getByLabel("Memo", { exact: true }).fill(fixture.feeMemo);
  for (const [number, account, column] of [[1, fixture.account, "Credit"], [2, "6107", "Debit"]]) {
    await page.getByRole("combobox", { name: "Account " + number, exact: true }).click();
    await page.getByRole("option", { name: new RegExp("^" + account + " ·") }).click();
    await page.getByLabel(column + " " + number, { exact: true }).fill(fixture.fee.slice(1));
  }
  await page.getByRole("button", { name: "Save draft", exact: true }).click();
  const journal = page.getByRole("link", { name: "Open journal", exact: true });
  const path = "/" + await journal.getAttribute("href");
  await journal.click();
  const details = page.getByRole("region", { name: "Record details" });
  await details.getByText("Pending review", { exact: true }).first().waitFor();
  await details.getByText("This draft is pending review. Ask a separate reviewer to open this journal and choose Post journal.").waitFor();
  assert.equal(await details.getByRole("button", { name: "Post journal", exact: true }).count(), 0);
  return path;
}

async function postJournalAsReviewer(page, reviewerCookie, path) {
  await asActor(page, reviewerCookie, path);
  const details = page.getByRole("region", { name: "Record details" });
  await details.getByText("Review the draft below, then choose Post journal.").waitFor();
  await details.getByRole("button", { name: "Post journal", exact: true }).click();
  await details.getByText("Posted", { exact: true }).first().waitFor();
}

async function previewJuneStatement(page, check, fixture, preparerCookie) {
  await openStatementImporter(page, fixture.name, preparerCookie);
  const preview = page.getByRole("region", { name: "Statement preview" });
  async function assertTotals(opening, movement, closing) {
    for (const [label, amount] of [["Opening balance", opening], ["Net movement", movement], ["Closing balance", closing]]) {
      await preview.getByText(label, { exact: true }).locator("..").getByText(amount, { exact: true }).waitFor();
    }
  }

  if (fixture.split) {
    const downloaded = page.waitForEvent("download");
    await page.getByRole("link", { name: "Download sample CSV" }).click();
    const sample = await downloaded;
    assert.equal(sample.suggestedFilename(), "ledgerwell-statement-sample.csv");
    const chunks = [];
    for await (const chunk of await sample.createReadStream()) chunks.push(chunk);
    const buffer = Buffer.concat(chunks);
    assert.match(buffer.toString(), /^reference,date,description,amount\r?\n/);
    check("statement-sample-csv-download", true);
    await previewStatementCsv(page, {
      start: "2027-01-01", end: "2027-01-31", opening: "100.00", closing: "115.00",
      name: sample.suggestedFilename(), buffer,
    });
    await assertTotals("$100.00", "$15.00", "$115.00");
    await preview.getByText("Validated transactions: 2", { exact: true }).waitFor();
    assert.equal(await preview.getByRole("list", { name: "Normalized transactions" }).getByRole("listitem").count(), 2);
    assert.deepEqual(await fixture.statements(), [], "Previewing the downloaded sample did not import a statement");
    check("downloaded-statement-sample-previews-and-ties", true);
    await page.getByRole("button", { name: "Edit statement details", exact: true }).click();
    await page.getByRole("combobox", { name: "Amount convention" }).click();
    await page.getByRole("option", { name: "Debit negative, credit positive" }).click();
  }
  await previewStatementCsv(page, {
    start: "2027-06-01", end: "2027-06-30", opening: "0", closing: fixture.closing,
    name: "fictional-statement.csv", buffer: Buffer.from(fixture.csv),
  });
  const dollars = value => (Number(value) < 0 ? "−" : "") + "$" + Math.abs(Number(value)).toFixed(2);
  await assertTotals("$0.00", dollars(fixture.closing), dollars(fixture.closing));
  const mapping = preview.locator('[aria-label="Column mapping"]');
  if (fixture.split) {
    await mapping.getByText("← Debit Amount", { exact: true }).waitFor();
    await mapping.getByText("← Credit Amount", { exact: true }).waitFor();
    await mapping.getByText("← Posted Date", { exact: true }).waitFor();
  } else {
    await mapping.getByText("← amount", { exact: true }).waitFor();
  }
  const normalized = preview.getByRole("list", { name: "Normalized transactions" });
  for (const [reference, date, amount] of fixture.expectedLines) {
    const row = normalized.getByRole("listitem").filter({ has: page.getByText(`${date} · ${reference}`, { exact: true }) });
    await row.getByText(dollars(amount), { exact: true }).waitFor();
  }
  assert.equal(await normalized.getByRole("listitem").count(), fixture.expectedLines.length);
  assert.deepEqual(await fixture.statements(), [], "Preview did not import any statement");
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "The statement preview fits the viewport");
  check(fixture.kind + "-csv-preview-without-writes", true);
}

async function matchStatementLine(page, line, memo, alternate) {
  await line.getByRole("button", { name: "Find match", exact: true }).click();
  await line.getByRole("combobox", { name: "Posted journal line" }).click();
  if (alternate) await page.getByRole("option", { name: alternate }).waitFor();
  await page.getByRole("option", { name: memo }).click();
  await line.getByRole("button", { name: "Match transaction", exact: true }).click();
  await line.getByText(/Matched/).waitFor();
}

export async function manualStatementJourney(page, check, fixture, preparerCookie, reviewerCookie) {
  await previewJuneStatement(page, check, fixture, preparerCookie);
  const confirm = page.getByRole("button", { name: "Confirm import", exact: true });
  const receipt = page.getByRole("status").filter({ hasText: "Statement imported." });
  const openStatement = page.getByRole("link", { name: "Open statement", exact: true });
  const receiptText = `Statement imported. ${fixture.name} · 2027-06-01 to 2027-06-30 · ${fixture.expectedLines.length} lines`;
  const record = page.getByRole("region", { name: "Record details" });
  const width = await page.evaluate(() => innerWidth);
  async function verifyOpen(id) {
    await page.waitForURL(url => url.hash === "#statements/" + id);
    await record.getByText("Supported CSV match", { exact: true }).waitFor();
    await record.getByText("Unposted fee exception", { exact: true }).waitFor();
  }

  const journalBatches = "**/api/ledger/journal-batches";
  let batchReads = 0;
  const unavailable = request => {
    batchReads++;
    return request.fulfill({ status: 503, json: { message: "Journal batches unavailable in this fixture." } });
  };
  await page.route(journalBatches, unavailable);
  let firstImport;
  try {
    await confirm.click();
    await receipt.getByText(receiptText, { exact: true }).waitFor();
    firstImport = await fixture.state();
    assert.equal(await openStatement.getAttribute("href"), "#statements/" + firstImport.statement.id);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "The statement receipt fits the viewport");
    await openStatement.press("Enter");
    await verifyOpen(firstImport.statement.id);
    assert.equal(batchReads, 0, "Opening the receipt needs no Journal batches read");
    check(`${fixture.kind}-csv-first-receipt-opens-${width}px`, true);
    await record.getByText("A separate reviewer can reconcile this statement after every transaction is matched and the statement balances.", { exact: true }).waitFor();
    assert.equal(await record.getByRole("button", { name: "Reconcile statement", exact: true }).count(), 0);
    check(fixture.kind + "-preparer-sees-reconciliation-guidance", true);
  } finally {
    await page.unroute(journalBatches, unavailable);
  }
  const { statement, detail: imported } = firstImport;
  assert.deepEqual(imported.lines.map(line => line.amount_cents).sort(),
    fixture.expectedLines.map(([, , amount]) => String(Number(amount) * 100)).sort());
  check(fixture.kind + "-csv-confirmed-once", true);
  const route = "/#statements/" + statement.id;

  await openStatementImporter(page, fixture.name, preparerCookie);
  if (fixture.split) {
    await page.getByRole("combobox", { name: "Amount convention" }).click();
    await page.getByRole("option", { name: "Debit negative, credit positive" }).click();
  }
  await previewStatementCsv(page, {
    start: "2027-06-01", end: "2027-06-30", opening: "0", closing: fixture.closing,
    name: "fictional-statement.csv", buffer: Buffer.from(fixture.csv),
  });
  await page.getByText("This statement is already imported. Confirming will reuse it.", { exact: true }).waitFor();
  const importApi = "**/api/ledger/bank-import";
  const rejected = "Preview the current statement before confirming the import.";
  await page.route(importApi, request => request.fulfill({ status: 409, json: { message: rejected } }), { times: 1 });
  await confirm.click();
  await page.getByRole("alert").filter({ hasText: rejected }).waitFor();
  assert.equal(await receipt.count(), 0);
  assert.equal(await openStatement.count(), 0);
  check(fixture.kind + "-csv-rejected-confirmation-no-receipt", true);

  await page.route("**/api/ledger/statements", request => request.fulfill({ json: [] }), { times: 1 });
  await confirm.click();
  await receipt.getByText(receiptText, { exact: true }).waitFor();
  await page.getByRole("alert").filter({ hasText: "The statement was saved, but Bank statements could not be loaded." }).waitFor();
  assert.equal((await fixture.state()).statement.id, statement.id);
  await page.getByRole("button", { name: "Retry opening statement", exact: true }).press("Enter");
  await verifyOpen(statement.id);
  check(`${fixture.kind}-csv-retry-opens-original-${width}px`, true);

  await asActor(page, preparerCookie, "/");
  const date = "2027-06-16";
  const bill = fixture.kind === "asset" ? await saveReviewBill(page, date) : undefined;
  if (bill) {
    check("bill-draft-links-to-journal-pending-review", true);
    await page.goto("/");
  }
  const feePath = await saveMatchingJournal(page, fixture, date);
  const fee = feePath.split("/").at(-1);
  const otherMemo = "Unrelated pending journal " + fixture.kind;
  await fixture.draftOther(otherMemo);
  check(fixture.kind + "-reviewer-cannot-post-own-draft", true);
  await page.goto(route);
  const row = text => page.getByRole("listitem").filter({ hasText: text });
  await matchStatementLine(page, row("Supported CSV match"), fixture.candidate, fixture.alternate);
  const exception = row("Unposted fee exception");
  await exception.getByRole("button", { name: "Find match" }).click();
  const empty = exception.getByRole("status");
  await empty.getByText(`No available posted journal lines for ${fixture.name} match −$${fixture.fee.slice(1)}.00.`).waitFor();
  await empty.getByText(/ask a separate reviewer to post it.*Find match again/).waitFor();
  assert.equal(await exception.getByRole("combobox", { name: "Posted journal line" }).count(), 0);
  for (const memo of [fixture.feeMemo, otherMemo, "REVIEW-HANDOFF", "Other company cash fixture"]) {
    assert.equal(await exception.getByText(memo, { exact: false }).count(), 0);
  }
  assert.deepEqual(await fixture.available(statement.id), []);
  check(fixture.kind + "-pending-journal-handoff-and-posted-only-candidates", true);
  const { detail: beforeRejectedMatch } = await fixture.state();
  await fixture.rejectPendingMatch(statement.id, fee, beforeRejectedMatch.matchRevision);
  const { detail: afterRejectedMatch } = await fixture.state();
  assert.equal(afterRejectedMatch.lines.find(line => line.reference === "fee").journal_id, null);
  assert.equal(afterRejectedMatch.matchRevision, beforeRejectedMatch.matchRevision);
  check(fixture.kind + "-pending-journal-cannot-be-saved-as-match", true);
  await asActor(page, reviewerCookie, route);
  await page.getByRole("button", { name: "Reconcile statement" }).click();
  await page.getByText("Match every bank transaction and resolve the statement difference.").waitFor();
  const { detail } = await fixture.state();
  assert.equal(detail.lines.find(line => line.reference === "match").journal_id, fixture.matchedJournal);
  assert.equal(detail.lines.find(line => line.reference === "fee").journal_id, null);
  check(fixture.kind + "-csv-manual-match-and-open-exception", true);

  if (bill) {
    await postJournalAsReviewer(page, reviewerCookie, bill);
    assert.deepEqual(await fixture.available(statement.id), [], "A posted bill does not create a bank line");
    await asActor(page, preparerCookie, "/");
    await openWorkspacePage(page, "Payables");
    await page.getByLabel("As of", { exact: true }).fill(date);
    await page.getByRole("button", { name: "Show aging", exact: true }).click();
    await page.getByRole("listitem").filter({ hasText: "REVIEW-HANDOFF" }).getByText(/^Posted · Due/).waitFor();
    check("bill-posted-by-separate-reviewer", true);
  }
  await postJournalAsReviewer(page, reviewerCookie, feePath);
  await asActor(page, preparerCookie, route);
  assert.deepEqual((await fixture.available(statement.id)).map(candidate => candidate.id), [fee]);
  await matchStatementLine(page, exception, fixture.feeMemo);
  assert.equal((await fixture.state()).detail.lines.find(line => line.reference === "fee").journal_id, fee);
  check(fixture.kind + "-preparer-matches-same-line-after-reviewer-posts", true);
  await asActor(page, reviewerCookie, route);
  await page.getByRole("button", { name: "Reconcile statement" }).click();
  await page.getByRole("heading", { name: "Saved reconciliation report" }).waitFor();
  await page.reload();
  const difference = page.getByText("Unexplained difference", { exact: true }).locator("..");
  await difference.getByText("$0.00", { exact: true }).waitFor();
  const feeLink = page.getByRole("link", { name: fixture.feeMemo, exact: true });
  await feeLink.waitFor();
  assert.equal(await feeLink.getAttribute("href"), "#journals/" + fee);
  await feeLink.click();
  await page.getByRole("region", { name: "Record details" }).getByText(fixture.feeMemo, { exact: true }).waitFor();
  assert.equal((await fixture.report(statement.id)).unexplained, "0");
  check(fixture.kind + "-saved-close-and-journal-drilldown", true);
}

export async function manualStatementJourneys(page, check, fixtures, preparerCookie, reviewerCookie) {
  const viewport = page.viewportSize();
  const desktop = viewport && viewport.width >= 768;
  try {
    for (const [index, fixture] of fixtures.entries()) {
      if (desktop) await page.setViewportSize(index === 0 ? { width: 1440, height: 900 } : { width: 375, height: 667 });
      await manualStatementJourney(page, check, fixture, preparerCookie, reviewerCookie);
    }
  } finally {
    if (desktop) await page.setViewportSize(viewport);
  }
}

export async function suggestedMatchJourney(page, check, fixture, preparerCookie, reviewerCookie, auditCount) {
  await previewJuneStatement(page, check, fixture, preparerCookie);
  await page.getByRole("button", { name: "Confirm import", exact: true }).click();
  await page.getByRole("status").filter({ hasText: "Statement imported." }).waitFor();
  const statement = (await fixture.statements()).find(row => row.name === fixture.name);
  assert.ok(statement, "The fictional suggestions statement was imported");
  const { id } = statement;
  const route = "/#statements/" + id;
  await page.goto(route);
  const region = page.getByRole("region", { name: "Suggested statement matches" });
  const preview = region.getByRole("button", { name: "Preview suggested matches" });
  const confirm = region.getByRole("button", { name: "Confirm suggested matches" });
  const original = await fixture.detail(id);
  const originalAudit = await auditCount?.(id);
  assert.equal(original.matchRevision, 0);
  assert.ok(original.lines.every(line => line.journal_id === null));
  const previewResponse = page.waitForResponse(response => new URL(response.url()).pathname === "/api/ledger/bank-match-preview");
  await preview.click();
  const response = await previewResponse;
  assert.equal(response.request().method(), "GET");
  assert.equal(response.status(), 200);
  await region.getByText("1 suggested match · 3 for manual review").waitFor();
  await preview.and(page.locator(":focus")).waitFor();
  const suggestion = region.getByRole("link", { name: "Same-day receipt journal", exact: true });
  assert.equal(await suggestion.getAttribute("href"), "#journals/" + fixture.unique);
  assert.equal(await region.getByRole("link").count(), 1);
  await region.getByText(/ambiguous .*Ambiguous match/).waitFor();
  for (const reference of ["different-day", "fee"]) {
    await region.getByText(new RegExp(reference + " .*No available same-date match")).waitFor();
  }
  assert.deepEqual(await fixture.detail(id), original);
  assert.equal(await auditCount?.(id), originalAudit);
  check("statement-preview-unique-only-and-read-only", true);

  const reviewed = { id, matchRevision: original.matchRevision, matches: [{ reference: "unique", journal: fixture.unique, line: 1 }] };
  const clearElsewhere = await fixture.useElsewhere();
  await confirm.click();
  await region.getByRole("alert").filter({ hasText: "Suggested matches changed. Preview the statement again." }).waitFor();
  assert.deepEqual(await fixture.detail(id), original);
  await preview.click();
  await region.getByText("0 suggested matches · 4 for manual review").waitFor();
  await region.getByText(/unique .*The journal line is already used/).waitFor();
  assert.equal(await confirm.count(), 0);
  check("statement-rejects-used-journal-in-preview-and-save", true);

  await clearElsewhere();
  await preview.click();
  await confirm.click();
  await region.getByText("1 suggested match saved.", { exact: true }).waitFor();
  await preview.and(page.locator(":focus")).waitFor();
  const confirmed = await fixture.detail(id);
  assert.equal(confirmed.matchRevision, 1);
  assert.equal(confirmed.lines.find(line => line.reference === "unique").journal_id, fixture.unique);
  await fixture.confirm(reviewed, 409);
  assert.deepEqual(await fixture.detail(id), confirmed);
  assert.equal(await auditCount?.(id), originalAudit === undefined ? undefined : originalAudit + 1);

  const lineList = page.getByRole("list", { name: "Statement transactions" });
  await matchStatementLine(page, lineList.getByRole("listitem").filter({ hasText: "Ambiguous deposit" }), fixture.manualMemo);
  await page.reload();
  await lineList.getByText("Matched · " + fixture.manualMemo, { exact: true }).waitFor();
  await lineList.getByText("Matched · Same-day receipt journal", { exact: true }).waitFor();
  const manual = await fixture.detail(id);
  assert.equal(manual.matchRevision, 2);
  assert.equal(manual.lines.find(line => line.reference === "ambiguous").journal_id, fixture.manual);
  assert.deepEqual(manual.lines.filter(line => !line.journal_id).map(line => line.reference), ["different-day", "fee"]);
  const overwrite = { reference: "ambiguous", journal: fixture.duplicate, line: 1 };
  await fixture.confirm({ id, matchRevision: confirmed.matchRevision, matches: [overwrite] }, 409);
  await fixture.earlyReconcile(id, manual.matchRevision);
  await asActor(page, reviewerCookie, route);
  await page.getByRole("button", { name: "Reconcile statement" }).click();
  await page.getByText("Match every bank transaction and resolve the statement difference.").waitFor();
  check("statement-confirm-reload-and-independent-close", true);

  const remaining = await fixture.postRemaining();
  await fixture.confirm({ id, matchRevision: manual.matchRevision, matches: [...remaining, overwrite] }, 409);
  assert.deepEqual(await fixture.detail(id), manual);
  assert.equal(await auditCount?.(id), originalAudit === undefined ? undefined : originalAudit + 2);
  await asActor(page, preparerCookie, route);
  await preview.click();
  await region.getByText("2 suggested matches · 0 for manual review").waitFor();
  await confirm.click();
  await region.getByText("2 suggested matches saved.").waitFor();
  const finished = await fixture.detail(id);
  assert.equal(finished.matchRevision, 4);
  for (const { reference, journal } of remaining) {
    assert.equal(finished.lines.find(line => line.reference === reference).journal_id, journal);
  }
  assert.equal(finished.lines.find(line => line.reference === "ambiguous").journal_id, fixture.manual);
  check("statement-batch-confirmation-atomic-and-retry-safe", true);
}

export async function bankRuleJourney(page, check, fixture, controllerCookie, preparerCookie) {
  await asActor(page, controllerCookie, "/");
  const navigation = page.getByRole("button", { name: "Open navigation", exact: true });
  const rules = page.getByRole("button", { name: "Bank Rules", exact: true });
  await navigation.or(rules).first().waitFor();
  if (await navigation.isVisible()) await navigation.click();
  await rules.click();
  await page.getByLabel("Rule name").fill("Monthly deposit");
  await page.getByRole("combobox", { name: "Bank or card account" }).click();
  await page.getByRole("option", { name: fixture.accountName, exact: true }).click();
  await page.getByLabel("Exact statement description").fill("Recurring deposit");
  await page.getByLabel("Exact posted journal memo").fill(fixture.memo);
  await page.getByLabel("Maximum days between dates").fill("2");
  const saved = page.waitForResponse(response => new URL(response.url()).pathname.endsWith("/bank-rule")
    && response.request().method() === "POST");
  await page.getByRole("button", { name: "Save bank rule" }).click();
  const result = await saved;
  assert.equal(result.status(), 200, "Save bank rule: " + ((await result.json()).message ?? ""));
  await page.getByText("Bank rule saved.", { exact: true }).waitFor();
  await page.getByRole("combobox", { name: "Bank rule", exact: true }).and(page.locator(":focus")).waitFor();
  check("save-bank-rule", true);

  for (const [index, period] of fixture.periods.entries()) {
    const id = await fixture.importPeriod(period);
    await asActor(page, preparerCookie, "/#statements/" + id);
    const preview = page.getByRole("button", { name: "Review bank rule suggestions" });
    const review = page.getByRole("region", { name: "Bank rule review" });
    const row = reference => review.getByRole("listitem").filter({ hasText: "Bank transaction " + reference });
    const match = reference => row(reference).getByRole("button", { name: "Confirm rule match" });
    await preview.click();
    await match(period.reference).waitFor();
    await preview.and(page.locator(":focus")).waitFor();
    assert.equal(await row(period.reference).getByRole("link", { name: fixture.memo }).getAttribute("href"), "#journals/" + period.journal);
    assert.equal((await fixture.detail(id)).matchRevision, 0);
    if (index === 1) {
      await row("ambiguous").getByText(/More than one possible match/).waitFor();
      await fixture.addCompetingJournal();
      await match("stale-oct").click();
      await page.getByText("The bank rule suggestion changed. Review suggestions again.", { exact: true }).waitFor();
      await preview.and(page.locator(":focus")).waitFor();
      assert.equal(await match("stale-oct").count(), 0);
      assert.equal((await fixture.detail(id)).matchRevision, 0);
      await fixture.matchOther(id);
      await preview.click();
      await row("stale-oct").getByText(/More than one possible match/).waitFor();
      assert.equal(await match("stale-oct").count(), 0);
    }
    await match(period.reference).click();
    await page.getByText("Unmatched transaction total " + period.difference, { exact: true }).waitFor();
    await preview.and(page.locator(":focus")).waitFor();
    const detail = await fixture.detail(id);
    assert.equal(detail.lines.find(row => row.reference === period.reference).journal_id, period.journal);
    assert.equal(detail.lines.find(row => row.reference === (index === 0 ? "exception" : "ambiguous")).journal_id, null);
    if (index === 0) await fixture.closeFirst(id);
    check(index === 0 ? "bank-rule-first-period-and-separate-approval" : "bank-rule-reused-with-visible-ambiguity", true);
  }
}

async function saveAchDraft(page, fixture, preparerCookie) {
  await asActor(page, preparerCookie, "/");
  const navigation = page.getByRole("button", { name: "Open navigation", exact: true });
  const receivables = page.getByRole("button", { name: "Receivables", exact: true });
  await navigation.or(receivables).first().waitFor();
  if (await navigation.isVisible()) await navigation.click();
  await receivables.click();
  await page.getByLabel("As of", { exact: true }).fill(fixture.through);
  await page.getByRole("button", { name: "Show aging", exact: true }).click();
  await page.getByText("Record batch ACH", { exact: true }).click();
  await page.getByRole("combobox", { name: "Customer", exact: true }).click();
  await page.getByRole("option", { name: fixture.customer, exact: true }).click();
  await page.getByLabel("ACH date", { exact: true }).fill(fixture.date);
  await page.getByRole("combobox", { name: "Account", exact: true }).click();
  await page.getByRole("option", { name: new RegExp(fixture.name) }).click();
  for (const { reference, amount } of fixture.invoices) await page.getByLabel(new RegExp(reference)).fill(amount);
  await page.getByText("ACH total $250.00", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Save ACH draft" }).click();
  const link = page.getByRole("link", { name: "Open ACH draft" });
  await link.waitFor();
  return (await link.getAttribute("href")).split("/").at(-1);
}

async function matchAchStatement(page, check, { statement, reference, description, journal, date, memo }, preparerCookie, reviewerCookie) {
  const route = "/#statements/" + statement;
  await asActor(page, preparerCookie, route);
  const row = page.getByRole("list", { name: "Statement transactions" }).getByRole("listitem")
    .filter({ has: page.getByText(description, { exact: true }) });
  await row.getByRole("button", { name: "Group card processor payout", exact: true }).waitFor();
  check("ach-statement-identifies-card-processor-action", true);
  const origin = new URL(page.url()).origin;
  const [response] = await Promise.all([page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.origin === origin && url.pathname === "/api/ledger/bank-candidates" && response.request().method() === "GET"
      && url.searchParams.get("id") === statement && url.searchParams.get("reference") === reference;
  }), row.getByRole("button", { name: "Find match", exact: true }).click()]);
  check("ach-find-match-candidate-request-ok", response.ok());
  assert.equal(response.status(), 200, "GET /api/ledger/bank-candidates");
  const candidates = await response.json();
  const hasSingleCandidate = candidates.length === 1 && candidates[0].id === journal;
  check("ach-find-match-returns-single-posted-cash-line", hasSingleCandidate);
  assert(hasSingleCandidate, "Find match must return the one posted ACH cash line");

  await row.getByRole("combobox", { name: "Posted journal line", exact: true }).click();
  const option = page.getByRole("option", { name: `${date} · ${memo}`, exact: true });
  await option.waitFor();
  assert.equal(await page.getByRole("option").count(), 1);
  await option.click();
  await row.getByRole("button", { name: "Match transaction", exact: true }).click();
  const matched = row.getByText("Matched · " + memo, { exact: true });
  await matched.waitFor();
  await page.reload();
  await matched.waitFor();
  check("ach-statement-match-persists-after-reload", true);

  await asActor(page, reviewerCookie, route);
  await page.getByRole("button", { name: "Reconcile statement", exact: true }).click();
  await page.getByRole("heading", { name: "Saved reconciliation report" }).waitFor();
  const difference = page.getByText("Unexplained difference", { exact: true }).locator("..");
  await difference.getByText("$0.00", { exact: true }).waitFor();
  check("ach-statement-review-reconciles-at-zero-difference", true);
}

export async function achBatchJourney(page, check, runAch, preparerCookie, reviewerCookie) {
  const { id, invoices } = await runAch({
    saveDraft: fixture => saveAchDraft(page, fixture, preparerCookie),
    matchAndReconcile: fixture => matchAchStatement(page, check, fixture, preparerCookie, reviewerCookie),
  });
  await asActor(page, preparerCookie, "/#journals/" + id);
  for (const invoice of invoices) {
    const target = page.getByRole("link", { name: invoice.reference, exact: true });
    assert.equal(await target.getAttribute("href"), "#journals/" + invoice.item);
  }
  await page.getByRole("link", { name: invoices[1].reference, exact: true }).click();
  await page.getByRole("region", { name: "Record details" }).getByText(new RegExp("Invoice " + invoices[1].reference)).waitFor();
  check("ach-two-invoices-one-cash-entry-zero-difference", true);
}

export async function structuredBillJourney(page, check, runBills, preparerCookie, reviewerCookie) {
  async function choose(scope, name, option) {
    await scope.getByRole("combobox", { name, exact: true }).click();
    await page.getByRole("option", { name: option, exact: typeof option === "string" }).click();
  }
  async function expense(index, { account, amount, department }) {
    const row = page.getByRole("group", { name: "Line " + index, exact: true });
    await choose(row, "Account", new RegExp("^" + account + " · "));
    await row.getByLabel("Amount (USD)", { exact: true }).fill(amount);
    if (department) await choose(row, "Department", department === "FIN" ? "Finance" : "Operations");
    else assert.match(await row.getByRole("combobox", { name: "Department" }).innerText(), /Unassigned/);
  }

  await asActor(page, preparerCookie, "/");
  async function saveInBrowser({ supplier, first, secondReference }) {
    await openWorkspacePage(page, "New bill");
    await choose(page, "Supplier", "Add new supplier");
    await page.getByLabel("New supplier name", { exact: true }).fill(supplier);
    await page.getByLabel("Bill reference", { exact: true }).fill(first.reference);
    await page.getByLabel("Invoice date", { exact: true }).fill(first.invoiceDate);
    await page.getByLabel("GL posting date", { exact: true }).fill(first.postingDate);
    await choose(page, "Due date method", "Use payment terms");
    await page.getByLabel("Days after invoice date", { exact: true }).fill(String(first.termsDays));
    for (const [index, line] of first.lines.entries()) {
      if (index > 0) await page.getByRole("button", { name: "Add expense line" }).click();
      await expense(index + 1, line);
    }
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    check("structured-bill-lines-fit-viewport", true);
    const save = page.getByRole("button", { name: "Save bill draft" });
    const savedBill = () => page.waitForResponse(response => new URL(response.url()).pathname === "/api/ledger/open-item"
      && response.request().method() === "POST" && response.status() === 201);
    const firstResponse = savedBill();
    await save.click();
    const firstBill = await (await firstResponse).json();
    const draftLink = page.getByRole("link", { name: "Open bill journal", exact: true });
    await draftLink.and(page.locator(`[href="#journals/${firstBill.id}"]`)).waitFor();
    await choose(page, "Supplier", supplier);
    await page.getByLabel("Bill reference", { exact: true }).fill(secondReference);
    await page.getByLabel("Invoice date", { exact: true }).fill(first.invoiceDate);
    await page.getByLabel("GL posting date", { exact: true }).fill(first.postingDate);
    await page.getByLabel("Due date", { exact: true }).fill("2026-11-25");
    await expense(1, first.lines.at(-1));
    const secondResponse = savedBill();
    await save.click();
    const secondBill = await (await secondResponse).json();
    assert.notEqual(secondBill.id, firstBill.id);
    await draftLink.and(page.locator(`[href="#journals/${secondBill.id}"]`)).waitFor();
    assert.equal(await page.getByLabel("Bill reference", { exact: true }).inputValue(), "");
    check("structured-bill-link-updates-after-each-save", true);
  }
  async function creditInBrowser({ reference, asOf, account, amount }) {
    await asActor(page, reviewerCookie, "/");
    await openWorkspacePage(page, "Payables");
    await page.getByLabel("As of", { exact: true }).fill(asOf);
    await page.getByRole("button", { name: "Show aging", exact: true }).click();
    const row = page.getByRole("listitem").filter({ has: page.getByText(new RegExp(" · " + reference + "$")) });
    await row.getByText(/Invoice 2026-09-15 · GL date 2026-11-02 · Age 62 days/).waitFor();
    await row.getByText("Posted · Due 2026-11-14 · $35.10 outstanding", { exact: true }).waitFor();
    check("structured-bills-reuse-supplier-and-age", true);
    await row.getByRole("button", { name: "Record settlement" }).click();
    await choose(page, "Settlement type", "Credit");
    await page.getByLabel("Settlement date", { exact: true }).fill(asOf);
    await page.getByLabel("Amount (USD)", { exact: true }).fill(amount);
    await choose(page, "Account", new RegExp("^" + account + " · "));
    await page.getByRole("combobox", { name: "Credit department", exact: true }).click();
    const finance = page.getByRole("option", { name: "Finance (FIN)", exact: true });
    await finance.waitFor();
    assert.deepEqual(await page.getByRole("option").allTextContents(), ["Finance (FIN)", "Operations (OPS)"]);
    await finance.click();
    const saved = page.waitForResponse(response => new URL(response.url()).pathname === "/api/ledger/settlement"
      && response.request().method() === "POST");
    await page.getByRole("button", { name: "Save settlement draft" }).click();
    const response = await saved;
    assert.equal(response.status(), 201, "POST /api/ledger/settlement");
    await page.getByRole("button", { name: "Save settlement draft" }).waitFor({ state: "hidden" });
    return response.json();
  }
  await runBills({ saveInBrowser, creditInBrowser });
  check("structured-bill-credit-reduces-selected-expense", true);
}

export async function journalCsvBrowserJourney(page, check, runJournalCsv, preparerCookie, scanForm = async () => {}) {
  await asActor(page, preparerCookie, "/");
  const navigation = page.getByRole("button", { name: "Open navigation", exact: true });
  const importPage = page.getByRole("button", { name: "Import journal CSV", exact: true });
  await navigation.or(importPage).first().waitFor();
  if (await navigation.isVisible()) await navigation.click();
  await importPage.click();

  const file = page.getByLabel("Journal CSV", { exact: true });
  const form = page.locator("form").filter({ has: file });
  const example = form.getByRole("link", { name: "Download example CSV", exact: true });
  await form.getByText(/Rows with the same reference form one journal.*positive amounts for debits.*negative amounts for credits.*add up to zero/).waitFor();
  await form.getByText(/fictional example uses account codes 5000 and 1000.*existing account codes/).waitFor();
  assert(await example.evaluate(link => {
    const bounds = link.getBoundingClientRect();
    return bounds.height >= 44 && bounds.left >= 0 && bounds.right <= innerWidth
      && document.documentElement.scrollWidth <= innerWidth;
  }), "The CSV example link fits the viewport and has a 44px touch target");
  await scanForm();
  const download = async () => {
    const received = page.waitForEvent("download");
    await example.click();
    const file = await received;
    assert.equal(file.suggestedFilename(), "journal-batch-example.csv");
    return text(await file.createReadStream());
  };
  const upload = async (source, csv, status) => {
    await form.getByLabel("Source name", { exact: true }).fill(source);
    await file.setInputFiles({ name: "journal-batch-example.csv", mimeType: "text/csv", buffer: Buffer.from(csv) });
    const submitted = page.waitForResponse(response => new URL(response.url()).pathname === "/api/ledger/batch-import"
      && response.request().method() === "POST");
    await form.getByRole("button", { name: "Create batch", exact: true }).click();
    const response = await submitted;
    assert.equal(response.status(), status, "POST /api/ledger/batch-import");
    if (status === 400) {
      await form.getByRole("alert").filter({ hasText: "Debits and credits must balance." }).waitFor();
      await scanForm();
    } else {
      await form.getByRole("status").filter({ hasText: "Batch saved for independent review." }).waitFor();
    }
    return response.json();
  };
  await runJournalCsv({ download, upload, check });
}

export async function invoiceDraftJourney(page, check, runInvoiceDraft, preparerCookie, reviewerCookie) {
  const receivables = "/?view=receivables";
  const drafts = page.getByRole("region", { name: "Invoice drafts", exact: true });
  const row = reference => drafts.getByRole("listitem").filter({ has: page.getByText(
    `${reference} · Fictional Draft Customer`, { exact: true }) });
  const submit = async (action, button, status) => {
    const [response] = await Promise.all([page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.origin === new URL(page.url()).origin && url.pathname === "/api/ledger/" + action
        && response.request().method() === "POST";
    }), button.click()]);
    assert.equal(response.status(), status, `POST /api/ledger/${action}`);
    return response.json();
  };
  const select = async (field, option, scope = page) => {
    await scope.getByRole("combobox", { name: field, exact: true }).click();
    await page.getByRole("option", { name: option, exact: true }).click();
  };
  return runInvoiceDraft({
    check,
    async save(journal, invoice) {
      await asActor(page, preparerCookie, "/");
      const navigation = page.getByRole("button", { name: "Open navigation", exact: true });
      const newJournal = page.getByRole("button", { name: "New journal", exact: true });
      await navigation.or(newJournal).first().waitFor();
      if (await navigation.isVisible()) await navigation.click();
      await newJournal.click();
      await page.getByLabel("Journal date", { exact: true }).fill(journal.date);
      await page.getByLabel("Memo", { exact: true }).fill(journal.memo);
      await select("Account 1", "1100 · Accounts receivable");
      await select("Account 2", "4000 · Service revenue");
      await page.getByLabel("Debit 1", { exact: true }).fill(invoice.amount);
      await page.getByLabel("Credit 2", { exact: true }).fill(invoice.amount);
      const rejection = await submit("draft", page.getByRole("button", { name: "Save draft", exact: true }), 400);
      assert.equal(rejection.code, "receivables-control-account");
      await page.getByRole("alert").filter({ hasText: /control account.*Receivables/ }).waitFor();
      await page.getByRole("link", { name: "Open Receivables", exact: true }).click();
      await drafts.getByRole("link", { name: "New invoice", exact: true }).click();
      check("invoice-journal-rejection-links-to-receivables", true);
      for (const [label, value] of [
        ["Customer", invoice.counterparty], ["Invoice reference", invoice.reference], ["Document date", invoice.date],
        ["Due date", invoice.due], ["Subtotal before tax (USD)", invoice.amount],
      ]) await page.getByLabel(label, { exact: true }).fill(value);
      await select("Department", "Finance");
      await select("Account", "4000 · Service revenue");
      await page.getByRole("checkbox", { name: "Record sales tax from billing provider" }).check();
      for (const [label, value] of [
        ["Source jurisdiction", invoice.tax.jurisdiction], ["Billing provider reference", invoice.tax.reference],
        ["Taxable subtotal (USD)", invoice.tax.taxable], ["Tax charged (USD)", invoice.tax.charged],
      ]) await page.getByLabel(label, { exact: true }).fill(value);
      const { id } = await submit("open-item", page.getByRole("button", { name: "Save invoice draft", exact: true }), 201);
      await page.getByRole("link", { name: "Find invoice drafts in Receivables", exact: true }).click();
      await row(invoice.reference).getByRole("button", { name: "Edit draft " + invoice.reference, exact: true }).waitFor();
      return id;
    },
    async edit(invoice, correction) {
      await asActor(page, reviewerCookie, receivables);
      const otherDraft = row(invoice.reference);
      await otherDraft.getByText("Only the person who created this draft can edit it.", { exact: true }).waitFor();
      assert.equal(await otherDraft.getByRole("button", { name: /^Edit draft/ }).count(), 0);
      check("invoice-draft-explains-reviewer-edit-restriction", true);
      await asActor(page, preparerCookie, receivables);
      await row(invoice.reference).getByRole("button", { name: "Edit draft " + invoice.reference, exact: true }).click();
      const editor = page.getByRole("region", { name: "Edit invoice draft " + invoice.reference, exact: true });
      assert.equal(await editor.getByLabel("Subtotal before tax (USD)", { exact: true }).inputValue(), invoice.amount);
      assert.equal(await editor.getByLabel("Tax charged (USD)", { exact: true }).inputValue(), invoice.tax.charged);
      await editor.getByRole("heading").and(page.locator(":focus")).waitFor();
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "Invoice draft editor fits the viewport");
      for (const [label, value] of [
        ["Invoice reference", correction.reference], ["Due date", correction.due], ["Subtotal before tax (USD)", correction.amount],
        ["Taxable subtotal (USD)", correction.tax.taxable], ["Tax charged (USD)", correction.tax.charged],
      ]) await editor.getByLabel(label, { exact: true }).fill(value);
      await submit("invoice-draft-update", editor.getByRole("button", { name: "Save invoice changes", exact: true }), 200);
      await row(correction.reference).getByRole("button", { name: "Edit draft " + correction.reference, exact: true }).waitFor();
    },
    async post(id, correction) {
      await asActor(page, reviewerCookie, "/#journals/" + id);
      const details = page.getByRole("region", { name: "Record details" });
      await details.getByText(`Invoice ${correction.reference} · ${correction.counterparty}`, { exact: true }).waitFor();
      await details.getByRole("cell", { name: "$45.25", exact: true }).waitFor();
      await submit("post", details.getByRole("button", { name: "Post journal", exact: true }), 200);
      await details.getByText("Posted", { exact: true }).first().waitFor();
      await details.getByText(/Posted invoice.*billing provider/).waitFor();
      await asActor(page, preparerCookie, receivables);
      await page.getByLabel("As of", { exact: true }).fill(correction.due);
      await page.getByRole("button", { name: "Show aging", exact: true }).click();
      const posted = page.getByRole("region", { name: "Aging results" }).getByRole("listitem")
        .filter({ hasText: correction.reference });
      await posted.getByText(/Posted invoice.*billing provider/).waitFor();
      await posted.getByRole("button", { name: "Record settlement", exact: true }).waitFor();
      assert.equal(await row(correction.reference).count(), 0);
    },
  });
}

export async function balancePreviewJourney(page, check, fixture, preparerCookie) {
  await openStatementImporter(page, fixture.name, preparerCookie);
  const preview = page.getByRole("region", { name: "Statement preview" });
  const confirm = page.getByRole("button", { name: "Confirm import", exact: true });
  const opening = page.getByLabel("Opening balance", { exact: true });
  const closing = page.getByLabel("Closing balance", { exact: true });
  const update = page.getByRole("button", { name: "Update preview", exact: true });
  await page.getByLabel("Opening date", { exact: true }).fill(fixture.input.start);
  await page.getByLabel("Closing date", { exact: true }).fill(fixture.input.end);
  await page.getByLabel("Bank CSV").setInputFiles({ name: "ambiguous.csv", mimeType: "text/csv",
    buffer: Buffer.from(fixture.input.csv.replace("2027-06-15", "6/7/2027")) });
  await page.getByRole("button", { name: "Preview statement", exact: true }).click();
  await page.getByRole("alert").filter({ hasText: /ambiguous/ }).waitFor();
  assert.equal(await preview.count(), 0);
  assert.equal(await page.getByRole("link", { name: "Open statement", exact: true }).count(), 0);
  await previewStatementCsv(page, { start: fixture.input.start, end: fixture.input.end, opening: "", closing: "",
    name: "balance-free.csv", buffer: Buffer.from(fixture.input.csv) });
  async function awaiting() {
    await preview.getByRole("status").filter({ hasText: "Awaiting verification." }).waitFor();
    await preview.getByText("Net movement", { exact: true }).locator("..").getByText("$15.00", { exact: true }).waitFor();
    assert.equal(await preview.getByRole("listitem").count(), 2);
    assert.equal(await confirm.isDisabled(), true);
    assert.deepEqual(await fixture.statements(), []);
  }
  await awaiting();
  await opening.focus();
  for (const character of "100") {
    await opening.pressSequentially(character);
    assert.equal(await opening.evaluate(element => document.activeElement === element), true, "Opening balance retains focus while typing");
  }
  assert.equal(await opening.inputValue(), "100");
  await opening.press("Tab");
  assert.equal(await closing.evaluate(element => document.activeElement === element), true, "Tab moves from opening to closing balance");
  await closing.pressSequentially("115");
  assert.equal(await closing.evaluate(element => document.activeElement === element), true, "Closing balance retains focus while typing");
  assert.equal(await closing.inputValue(), "115");
  await closing.press("Tab");
  assert.equal(await closing.evaluate(element => document.activeElement === element), false, "Tab leaves the closing balance normally");
  check("balance-entry-keeps-keyboard-focus", true);
  await closing.fill("");
  await update.click();
  await awaiting();
  await opening.fill("");
  await closing.fill("115");
  await update.click();
  await awaiting();
  check("missing-balance-previews-net-15-no-import", true);

  let release;
  const held = new Promise(resolve => { release = resolve; });
  let requested;
  const waiting = new Promise(resolve => { requested = resolve; });
  await page.route("**/api/ledger/bank-import-preview", async route => {
    const response = await route.fetch();
    requested();
    await held;
    await route.fulfill({ response });
  }, { times: 1 });
  await opening.fill("100");
  await update.click();
  await waiting;
  await closing.fill("110");
  release();
  await update.waitFor();
  assert.equal(await confirm.count(), 0, "An outdated tying response cannot enable confirmation");
  await update.click();
  await preview.getByText(/transactions do not tie/).waitFor();
  assert.equal(await confirm.isDisabled(), true);
  check("changed-balances-discard-outdated-preview", true);
  await closing.fill("115");
  await update.click();
  await confirm.waitFor();
  await closing.fill("116");
  await closing.fill("115");
  assert.equal(await confirm.count(), 0, "Restoring an input does not restore its old validation");
  await update.click();
  assert.equal(await confirm.isEnabled(), true);
  const submitted = page.waitForResponse(response => new URL(response.url()).pathname === "/api/ledger/bank-import"
    && response.request().method() === "POST");
  await confirm.click();
  const response = await submitted;
  assert.equal(response.status(), 201);
  const { id } = await response.json();
  await fixture.verifyImport(response.request().postDataJSON(), id);
  await page.getByRole("status").filter({ hasText: "Statement imported." })
    .getByText(`Statement imported. ${fixture.name} · ${fixture.input.start} to ${fixture.input.end} · 2 lines`, { exact: true }).waitFor();
  const link = page.getByRole("link", { name: "Open statement", exact: true });
  assert.equal(await link.getAttribute("href"), "#statements/" + id);
  await link.click();
  await page.waitForURL(url => url.hash === "#statements/" + id);
  await page.getByRole("region", { name: "Record details" }).getByText("Fictional deposit", { exact: true }).waitFor();
  check("verified-100-to-115-import-once-exact-link", true);
}

export async function statementExclusionJourney(page, check, fixture, preparerCookie, reviewerCookie) {
  await openStatementImporter(page, fixture.name, preparerCookie);
  await previewStatementCsv(page, {
    start: fixture.start, end: fixture.end, opening: fixture.opening, closing: fixture.closing,
    name: "duplicate-debit.csv", buffer: Buffer.from(fixture.csv),
  });
  const preview = page.getByRole("region", { name: "Statement preview" });
  const difference = preview.getByText("Difference", { exact: true }).locator("..");
  const confirm = page.getByRole("button", { name: "Confirm import", exact: true });
  await difference.getByText("−$150.00", { exact: true }).waitFor();
  const duplicate = preview.getByRole("listitem").filter({ hasText: "duplicate-debit" });
  await duplicate.getByText("Reference already imported", { exact: true }).waitFor();
  assert.equal(await confirm.isDisabled(), true);
  assert.equal(await duplicate.getByRole("button", { name: "Exclude row 3" }).isEnabled(), true);
  check("prior-statement-duplicate-stays-editable", true);
  check("duplicate-debit-unresolved-import-blocked", true);

  async function excludeDuplicate(checkReason = false) {
    await preview.getByRole("button", { name: "Exclude row 3", exact: true }).click();
    const reason = preview.getByLabel("Reason for excluding row 3");
    if (checkReason) {
      await preview.getByRole("button", { name: "Apply exclusion" }).click();
      await preview.getByText("Enter a reason for the exclusion.", { exact: true }).waitFor();
    }
    await reason.fill(fixture.reason);
    await reason.press("Tab");
    await page.keyboard.press("Enter");
    await difference.getByText("$0.00", { exact: true }).waitFor();
    await preview.getByText("Closing balance", { exact: true }).locator("..").getByText("$8,465.00", { exact: true }).waitFor();
    await preview.getByText("Included: 1 · Excluded: 1", { exact: true }).waitFor();
    assert.equal(await duplicate.getByText("Reference already imported", { exact: true }).count(), 0);
    assert.equal(await confirm.isEnabled(), true);
  }
  await excludeDuplicate(true);
  await page.getByLabel("Closing balance", { exact: true }).fill("");
  await page.getByRole("button", { name: "Update preview", exact: true }).click();
  await confirm.waitFor();
  assert.equal(await confirm.isDisabled(), true);
  await duplicate.getByText("Excluded · " + fixture.reason, { exact: true }).waitFor();
  await page.getByLabel("Closing balance", { exact: true }).fill("8466.00");
  await page.getByRole("button", { name: "Update preview", exact: true }).click();
  await preview.getByText(/transactions do not tie/).waitFor();
  await duplicate.getByText("Excluded · " + fixture.reason, { exact: true }).waitFor();
  assert.equal(await confirm.isDisabled(), true);
  await page.getByLabel("Closing balance", { exact: true }).fill(fixture.closing);
  await page.getByRole("button", { name: "Update preview", exact: true }).click();
  await difference.getByText("$0.00", { exact: true }).waitFor();
  await preview.getByRole("button", { name: "Restore row 3", exact: true }).click();
  await difference.getByText("−$150.00", { exact: true }).waitFor();
  await duplicate.getByText("Reference already imported", { exact: true }).waitFor();
  assert.equal(await confirm.isDisabled(), true);
  await excludeDuplicate();
  check("duplicate-debit-exclusion-ties-to-8465", true);

  const submitted = page.waitForResponse(response =>
    new URL(response.url()).pathname === "/api/ledger/bank-import" && response.request().method() === "POST");
  await confirm.click();
  const response = await submitted;
  assert.equal(response.status(), 201);
  const { id } = await response.json();
  await page.getByRole("status").filter({ hasText: "Statement imported." }).getByText(/· 1 line$/).waitFor();
  await fixture.verifyImport(response.request().postDataJSON(), id);
  await asActor(page, reviewerCookie, "/#statements/" + id);
  const receipt = page.getByRole("region", { name: "Import receipt" });
  await receipt.getByText("Reason · " + fixture.reason, { exact: true }).waitFor();
  await receipt.getByText(fixture.date + " · duplicate-debit", { exact: true }).waitFor();
  await receipt.getByText("Original CSV values", { exact: true }).click();
  await receipt.getByText("duplicate-debit", { exact: true }).waitFor();
  assert.equal(await page.getByRole("list", { name: "Statement transactions" }).getByRole("listitem").count(), 1);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "The import receipt fits the viewport");
  check("duplicate-debit-audited-exclusion-without-posting", true);
}

export async function checkHostedPayout({
  origin, cookie, reviewerCookie, controllerCookie, fixture, statements, exclusions, balancePreview,
  bankRules, suggestions, runSingleReceipt, runAch, runBills, runJournalCsv, runInvoiceDraft, runStoreLocations,
}) {
  const runtime = "/certification-browser/probe.mjs";
  const { verifyBrowser } = await import(runtime);
  return verifyBrowser({ origin, cookie, scenario: "ledgerwell-bank-and-card-reconciliation" }, async (page, reportCheck) => {
    const labels = new Map();
    function check(name, passed) {
      // The shared browser receipt permits at most 50 characters per assertion name.
      const label = name.slice(0, 50);
      assert.equal(labels.get(label) ?? name, name, "Hosted browser assertion labels must be distinct");
      labels.set(label, name);
      reportCheck(label, passed);
    }
    await payoutBrowserJourney(page, check, fixture);
    await receiptsJourney(page, check, fixture.runReceipts, cookie, reviewerCookie);
    await singleReceiptPayoutJourney(page, check, runSingleReceipt, cookie);
    await manualStatementJourneys(page, check, statements, cookie, reviewerCookie);
    await balancePreviewJourney(page, check, balancePreview, cookie);
    await statementExclusionJourney(page, check, exclusions, cookie, reviewerCookie);
    await bankRuleJourney(page, check, bankRules, controllerCookie, cookie);
    await suggestedMatchJourney(page, check, suggestions, cookie, reviewerCookie);
    await achBatchJourney(page, check, runAch, cookie, reviewerCookie);
    await structuredBillJourney(page, check, runBills, cookie, reviewerCookie);
    await journalCsvBrowserJourney(page, check, runJournalCsv, cookie);
    await manualJournalJourney(page, check, "Manual journal browser certification", cookie, reviewerCookie);
    await invoiceDraftJourney(page, check, runInvoiceDraft, cookie, reviewerCookie);
    await storeLocationJourney(page, check, runStoreLocations, { controllerCookie, preparerCookie: cookie, reviewerCookie });
  });
}

export async function receiptsJourney(page, check, runReceipts, preparerCookie, reviewerCookie, removePosting) {
  async function openReceivables(cookie) {
    await asActor(page, cookie, "/");
    const nav = page.getByRole("button", { name: "Open navigation", exact: true });
    const receivables = page.getByRole("button", { name: "Receivables", exact: true });
    await nav.or(receivables).first().waitFor();
    if (await nav.isVisible()) await nav.click();
    await receivables.click();
  }
  const report = page.getByRole("region", { name: "Receivables tie-out" });
  const invoiceRow = page.getByRole("region", { name: "Aging results" }).getByRole("listitem")
    .filter({ hasText: "Fictional Indigo Workshop · INDIGO-120" });
  async function show(date) {
    await page.getByLabel("As of", { exact: true }).fill(date);
    await page.getByRole("button", { name: "Show aging", exact: true }).click();
    await report.getByText("As of " + date, { exact: true }).waitFor();
  }
  async function draftId(name) {
    const link = page.getByRole("link", { name, exact: true });
    await link.waitFor();
    return (await link.getAttribute("href")).split("/").at(-1);
  }
  const fixture = await runReceipts({
    async saveReceipt(receipt) {
      await openReceivables(preparerCookie);
      await page.getByText("Record customer receipt", { exact: true }).click();
      await page.getByLabel("Customer name", { exact: true }).fill(receipt.counterparty);
      await page.getByLabel("Receipt reference", { exact: true }).fill(receipt.reference);
      await page.getByLabel("Receipt date", { exact: true }).fill(receipt.date);
      await page.getByLabel("Amount (USD)", { exact: true }).fill(receipt.amount);
      await page.getByRole("combobox", { name: "Account", exact: true }).click();
      await page.getByRole("option", { name: /Fictional receipts cash/ }).click();
      await page.getByRole("button", { name: "Save receipt draft", exact: true }).click();
      return draftId("Open receipt draft");
    },
    async saveAllocation(allocation) {
      await show(allocation.early);
      const receipts = report.getByRole("list", { name: "Unapplied customer receipts" });
      await receipts.getByText("$50.00 unapplied", { exact: true }).waitFor();
      await receipts.getByText("Apply receipt", { exact: true }).click();
      await receipts.getByRole("combobox", { name: "Invoice", exact: true }).click();
      await page.getByRole("option", { name: /INDIGO-120.*120\.00 open/ }).click();
      await receipts.getByLabel("Allocation date", { exact: true }).fill(allocation.date);
      await receipts.getByLabel("Amount (USD)", { exact: true }).fill(allocation.amount);
      await receipts.getByRole("button", { name: "Save allocation draft", exact: true }).click();
      return draftId("Open allocation draft");
    },
    async approveWhileReading(date, approve) {
      const path = "**/api/ledger/receivables-tie-out?date=" + date;
      let approved;
      let separateAgingReads = 0;
      const countAging = request => {
        if (new URL(request.url()).pathname === "/api/ledger/open-items") separateAgingReads++;
      };
      page.on("request", countAging);
      await page.route(path, async route => {
        // Keep the pre-approval snapshot in flight until the reviewer commits.
        const snapshot = await route.fetch();
        approved = approve();
        await approved;
        await route.fulfill({ response: snapshot });
      }, { times: 1 });
      try {
        await show(date);
        assert.ok(approved, "The allocation was approved while the report request was pending");
        assert.equal(separateAgingReads, 0, "The screen obtains aging from its tie-out response");
        const aging = await page.getByRole("region", { name: "Aging results" })
          .getByText(/Outstanding .*Overdue/).textContent();
        const control = await report.getByText("Open invoices", { exact: true })
          .locator("xpath=following-sibling::dd[1]").textContent();
        assert.ok(aging.includes("Outstanding " + control + " ·"), "Displayed aging and tie-out agree during approval");
        await invoiceRow.getByText(/\$120\.00 outstanding/).waitFor();
        check("receipt-approval-consistent-aging", true);
      } finally {
        page.off("request", countAging);
        await page.unroute(path);
      }
    },
  });
  await openReceivables(reviewerCookie);
  await show(fixture.late);
  await report.getByText("$20.00 unapplied", { exact: true }).waitFor();
  await invoiceRow.getByText(/\$90\.00 outstanding/).waitFor();
  await report.getByText("Both balances match their ledger accounts.", { exact: true }).waitFor();
  await report.getByText("Ledger activity", { exact: true }).click();
  const activity = report.getByRole("link", { name: "Apply receipt INDIGO-50 to invoice INDIGO-120", exact: true });
  await activity.first().waitFor();
  assert.equal(await activity.first().getAttribute("href"), "#journals/" + fixture.allocation.id);
  assert.equal(await report.getByRole("link", { name: /Invoice INDIGO-120/ }).last().getAttribute("href"), "#journals/" + fixture.invoice.id);
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "Receivables tie-out fits the viewport");
  await activity.first().click();
  const detail = page.getByRole("region", { name: "Record details" });
  const sourceReceipt = detail.getByRole("link", { name: "Receipt INDIGO-50", exact: true });
  await sourceReceipt.waitFor();
  assert.equal(await sourceReceipt.getAttribute("href"), "#journals/" + fixture.receipt.id);
  assert.equal(await detail.getByRole("link", { name: "Invoice INDIGO-120", exact: true }).getAttribute("href"), "#journals/" + fixture.invoice.id);
  await openReceivables(reviewerCookie);
  await show(fixture.exceptionDate);
  await report.getByText("Unresolved posting differences", { exact: true }).waitFor();
  const unmatched = report.getByRole("link", { name: fixture.adjustment.memo, exact: true });
  await unmatched.waitFor();
  assert.equal(await unmatched.getAttribute("href"), "#journals/" + fixture.adjustment.id);
  if (removePosting) {
    await removePosting(fixture.allocation.id);
    await show(fixture.late);
    const missing = report.getByRole("listitem").filter({ has: page.getByText("Missing ledger posting", { exact: true }) });
    const link = missing.getByRole("link", { name: "Apply receipt INDIGO-50 to invoice INDIGO-120", exact: true }).first();
    await link.waitFor();
    assert.equal(await link.getAttribute("href"), "#journals/" + fixture.allocation.id);
    await link.click();
    await detail.getByText("No ledger lines are recorded for this journal.", { exact: true }).waitFor();
    await sourceReceipt.waitFor();
    assert.equal(await sourceReceipt.getAttribute("href"), "#journals/" + fixture.receipt.id);
    assert.equal(await detail.getByRole("link", { name: "Invoice INDIGO-120", exact: true }).getAttribute("href"), "#journals/" + fixture.invoice.id);
    check("missing-ledger-posting-opens-source", true);
    await openReceivables(reviewerCookie);
  }
  await show(fixture.early);
  await report.getByText("$50.00 unapplied", { exact: true }).waitFor();
  await invoiceRow.getByText(/\$120\.00 outstanding/).waitFor();
  check("receipts-two-period-tie-out-and-journal-links", true);
  return fixture;
}
