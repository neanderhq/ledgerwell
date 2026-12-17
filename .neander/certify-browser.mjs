import assert from "node:assert/strict";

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
  await page.goto(route);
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

  const fee = await fixture.postFee();
  await asActor(page, preparerCookie, route);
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
  await page.getByRole("region", { name: "Record details" }).getByText(fixture.feeMemo, { exact: true }).waitFor();
  assert.equal((await fixture.report(statement.id)).unexplained, "0");
  check(fixture.kind + "-saved-close-and-journal-drilldown", true);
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

export async function structuredBillJourney(page, check, runBills, preparerCookie, reviewerCookie) {
  async function openSection(name) {
    const navigation = page.getByRole("button", { name: "Open navigation", exact: true });
    const section = page.getByRole("button", { name, exact: true });
    await navigation.or(section).first().waitFor();
    if (await navigation.isVisible()) await navigation.click();
    await section.click();
  }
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
    await openSection("New bill");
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
    await save.click();
    await page.getByText(/Draft saved\. It will appear in aging/).waitFor();
    await choose(page, "Supplier", supplier);
    await page.getByLabel("Bill reference", { exact: true }).fill(secondReference);
    await page.getByLabel("Invoice date", { exact: true }).fill(first.invoiceDate);
    await page.getByLabel("GL posting date", { exact: true }).fill(first.postingDate);
    await page.getByLabel("Due date", { exact: true }).fill("2026-11-25");
    await expense(1, first.lines.at(-1));
    await save.click();
    await page.waitForFunction(() => document.querySelector("#bill-reference")?.value === "");
  }
  async function creditInBrowser({ reference, asOf, account, amount }) {
    await asActor(page, reviewerCookie, "/");
    await openSection("Payables");
    await page.getByLabel("As of", { exact: true }).fill(asOf);
    await page.getByRole("button", { name: "Show aging", exact: true }).click();
    const row = page.getByRole("listitem").filter({ has: page.getByText(new RegExp(" · " + reference + "$")) });
    await row.getByText(/Invoice 2026-09-15 · GL date 2026-11-02 · Age 62 days/).waitFor();
    await row.getByText("Due 2026-11-14 · $35.10 outstanding", { exact: true }).waitFor();
    check("structured-bills-reuse-supplier-and-age-from-invoice-date", true);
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
  check("structured-bill-credit-reduces-only-selected-department-expense", true);
}

export async function checkHostedPayout({ origin, cookie, reviewerCookie, controllerCookie, fixture, statements, bankRules, runAch, runBills }) {
  const runtime = "/certification-browser/probe.mjs";
  const { verifyBrowser } = await import(runtime);
  return verifyBrowser({ origin, cookie, scenario: "ledgerwell-bank-and-card-reconciliation" }, async (page, check) => {
    await payoutBrowserJourney(page, check, fixture);
    for (const statement of statements) await manualStatementJourney(page, check, statement, cookie, reviewerCookie);
    await bankRuleJourney(page, check, bankRules, controllerCookie, cookie);
    await achBatchJourney(page, check, runAch, cookie);
    await structuredBillJourney(page, check, runBills, cookie, reviewerCookie);
  });
}
