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
  await row.getByRole("button", { name: "Group card payout" }).click();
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

export async function manualStatementJourney(page, check, fixture, preparerCookie, reviewerCookie) {
  await asActor(page, preparerCookie, "/");
  const openNavigation = page.getByRole("button", { name: "Open navigation", exact: true });
  const importStatement = page.getByRole("button", { name: "Import bank CSV", exact: true });
  await openNavigation.or(importStatement).first().waitFor();
  if (await openNavigation.isVisible()) await openNavigation.click();
  await importStatement.click();
  await page.getByRole("combobox", { name: "Bank or card account" }).click();
  await page.getByRole("option", { name: fixture.name, exact: true }).click();
  for (const [label, value] of [
    ["Opening date", "2027-06-01"], ["Closing date", "2027-06-30"],
    ["Opening balance", "0"], ["Closing balance", fixture.closing],
  ]) await page.getByLabel(label).fill(value);
  await page.getByLabel("Bank CSV").setInputFiles({
    name: "fictional-statement.csv", mimeType: "text/csv", buffer: Buffer.from(fixture.csv),
  });
  await page.getByRole("button", { name: "Import statement", exact: true }).click();
  await page.getByText(/Statement imported/).waitFor();
  const { statement } = await fixture.state();
  const route = "/#statements/" + statement.id;
  await page.goto("/#accounts/" + fixture.account);
  const statementLink = page.getByRole("link", { name: "2027-06-01 to 2027-06-30", exact: true });
  assert.equal(await statementLink.getAttribute("href"), "#statements/" + statement.id);
  await statementLink.click();
  check(fixture.kind + "-account-opens-its-statement", true);
  const row = text => page.getByRole("listitem").filter({ hasText: text });
  async function match(line, memo, alternate) {
    await line.getByRole("button", { name: "Find match", exact: true }).click();
    await line.getByRole("combobox", { name: "Posted journal line" }).click();
    if (alternate) await page.getByRole("option", { name: alternate }).waitFor();
    await page.getByRole("option", { name: memo }).click();
    await line.getByRole("button", { name: "Match transaction", exact: true }).click();
    await line.getByText(/Matched/).waitFor();
  }
  await match(row("Supported CSV match"), fixture.candidate, fixture.alternate);
  const exception = row("Unposted fee exception");
  await exception.getByRole("button", { name: "Find match" }).click();
  await exception.getByText("No available posted lines have this amount.").waitFor();
  await asActor(page, reviewerCookie, route);
  await page.getByRole("button", { name: "Reconcile statement" }).click();
  await page.getByText("Match every bank transaction and resolve the statement difference.").waitFor();
  const { detail } = await fixture.state();
  assert.equal(detail.lines.find(line => line.reference === "match").journal_id, fixture.matchedJournal);
  assert.equal(detail.lines.find(line => line.reference === "fee").journal_id, null);
  check(fixture.kind + "-csv-manual-match-and-open-exception", true);

  await asActor(page, preparerCookie, route);
  await exception.getByRole("button", { name: "Categorize or split" }).click();
  await exception.getByRole("combobox", { name: "Account 1", exact: true }).click();
  await page.getByRole("option", { name: "Processing fees", exact: true }).click();
  await exception.getByRole("button", { name: "Add allocation" }).click();
  await exception.getByRole("combobox", { name: "Account 2", exact: true }).click();
  await page.getByRole("option", { name: "Operating expense", exact: true }).click();
  await exception.getByLabel("Amount 1", { exact: true }).fill("1.00");
  await exception.getByLabel("Amount 2", { exact: true }).fill(fixture.allocations[1]);
  const save = exception.getByRole("button", { name: "Save categorization draft" });
  await save.click();
  await exception.getByText("Allocations must add up to the transaction amount.", { exact: true }).waitFor();
  await exception.getByLabel("Amount 1", { exact: true }).fill(fixture.allocations[0]);
  await save.click();
  await exception.getByText("Categorization is awaiting independent posting.", { exact: false }).waitFor();
  const pending = (await fixture.state()).detail.lines.find(line => line.reference === "fee");
  assert.equal(pending.journal_id, null);
  const fee = pending.categorization_id;
  assert.ok(fee);
  assert.equal(await exception.getByRole("link", { name: "Open categorization journal" }).getAttribute("href"), "#journals/" + fee);
  await fixture.postFee(statement.id, fee);
  check(fixture.kind + "-categorization-balances-and-requires-independent-posting", true);
  await page.reload();
  await match(exception, fixture.feeMemo);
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
  await page.waitForURL(url => url.hash === "#journals/" + fee);
  const journal = page.getByRole("region", { name: "Record details" });
  await journal.getByRole("heading", { name: "Journal lines", exact: true }).waitFor();
  await journal.getByRole("cell", { name: "Processing fees", exact: true }).waitFor();
  assert.equal((await fixture.report(statement.id)).unexplained, "0");
  check(fixture.kind + "-saved-close-and-journal-drilldown", true);
}

export async function billPaymentJourney(page, { statement, paid, unpaid }, preparerCookie) {
  await asActor(page, preparerCookie, "/#statements/" + statement);
  const payment = page.getByRole("listitem").filter({ hasText: "Vendor withdrawal" });
  await payment.getByRole("button", { name: "Find match" }).click();
  const reference = payment.getByLabel("Bill reference", { exact: true });
  const search = payment.getByRole("button", { name: "Find by bill reference" });
  await reference.fill(unpaid);
  await search.click();
  await payment.getByText("No available posted bill payments match this reference and amount.").waitFor();
  await reference.fill(paid);
  await search.click();
  await payment.getByRole("combobox", { name: "Posted journal line" }).click();
  await page.getByRole("option", { name: new RegExp(paid) }).click();
  await payment.getByRole("button", { name: "Match transaction" }).click();
  await payment.getByText(/Matched/).waitFor();
  await page.getByRole("listitem").filter({ hasText: "Another withdrawal" }).getByRole("button", { name: "Find match" }).waitFor();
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

export async function achBatchJourney(page, check, runAch, preparerCookie) {
  const { id, invoices } = await runAch(fixture => saveAchDraft(page, fixture, preparerCookie));
  await asActor(page, preparerCookie, "/#journals/" + id);
  for (const invoice of invoices) {
    const target = page.getByRole("link", { name: invoice.reference, exact: true });
    assert.equal(await target.getAttribute("href"), "#journals/" + invoice.item);
  }
  await page.getByRole("link", { name: invoices[1].reference, exact: true }).click();
  await page.getByRole("region", { name: "Record details" }).getByText(new RegExp("Invoice " + invoices[1].reference)).waitFor();
  check("ach-two-invoices-one-cash-entry-zero-difference", true);
}

export async function journalCsvBrowserJourney(page, check, runJournalCsv, scanForm = async () => {}) {
  await page.goto("/");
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

export async function checkHostedPayout({ origin, cookie, reviewerCookie, controllerCookie, fixture, statements, bankRules, runAch, runBills, runJournalCsv }) {
  const runtime = "/certification-browser/probe.mjs";
  const { verifyBrowser } = await import(runtime);
  return verifyBrowser({ origin, cookie, scenario: "ledgerwell-bank-and-card-reconciliation" }, async (page, check) => {
    await payoutBrowserJourney(page, check, fixture);
    for (const statement of statements) await manualStatementJourney(page, check, statement, cookie, reviewerCookie);
    await runBills(bill => billPaymentJourney(page, bill, cookie));
    check("posted-bill-reference-matches-once-without-new-cash", true);
    await bankRuleJourney(page, check, bankRules, controllerCookie, cookie);
    await achBatchJourney(page, check, runAch, cookie);
    await journalCsvBrowserJourney(page, check, runJournalCsv);
  });
}
