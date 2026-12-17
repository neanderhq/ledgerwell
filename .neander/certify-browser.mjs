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

async function fillJuneStatement(page, fixture) {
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
}

async function importReceiptJourney(page, check, fixture) {
  const submit = page.getByRole("button", { name: "Import statement", exact: true });
  const receipt = page.getByRole("status").filter({ hasText: "Statement imported." });
  const openStatement = page.getByRole("link", { name: "Open statement", exact: true });
  const receiptText = `Statement imported. ${fixture.name} · 2027-06-01 to 2027-06-30 · 2 lines`;
  const record = page.getByRole("region", { name: "Record details" });
  const width = await page.evaluate(() => innerWidth);
  async function openReceipt(route) {
    assert.equal(await openStatement.getAttribute("href"), route.slice(1));
    await openStatement.press("Enter");
    await record.getByText("Supported CSV match", { exact: true }).waitFor();
    await record.getByText("Unposted fee exception", { exact: true }).waitFor();
    assert.equal(new URL(page.url()).hash, route.slice(1));
  }

  const journalBatches = "**/api/ledger/journal-batches";
  let batchReads = 0;
  const unavailable = route => {
    batchReads++;
    return route.fulfill({ status: 503, json: { message: "Journal batches unavailable in this fixture." } });
  };
  let statement;
  let route;
  await page.route(journalBatches, unavailable);
  try {
    await submit.click();
    await receipt.getByText(receiptText, { exact: true }).waitFor();
    ({ statement } = await fixture.state());
    route = "/#statements/" + statement.id;
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "Import receipt fits the viewport");
    check(`${fixture.kind}-csv-import-receipt-${width}px`, true);
    await openReceipt(route);
    assert.equal(batchReads, 0, "Opening the first receipt does not read Journal batches");
    check(`${fixture.kind}-csv-first-receipt-opens-${width}px`, true);
  } finally {
    await page.unroute(journalBatches, unavailable);
  }

  await page.getByRole("button", { name: "Close record", exact: true }).click();
  await fillJuneStatement(page, fixture);
  await submit.click();
  await receipt.getByText(receiptText, { exact: true }).waitFor();
  const closing = page.getByLabel("Closing balance");
  await closing.fill("0");
  await submit.click();
  await page.getByRole("alert").getByText("The transactions do not tie to the opening and closing balances.").waitFor();
  assert.equal(await receipt.count(), 0);
  assert.equal(await openStatement.count(), 0);
  check(`${fixture.kind}-csv-rejected-import-clears-receipt`, true);

  await closing.fill(fixture.closing);
  await submit.click();
  await receipt.getByText(receiptText, { exact: true }).waitFor();
  assert.equal((await fixture.state()).statement.id, statement.id);
  await openReceipt(route);
  check(`${fixture.kind}-csv-retry-opens-original-statement-${width}px`, true);

  await page.getByRole("button", { name: "Close record", exact: true }).click();
  await fillJuneStatement(page, fixture);
  // Simulate a statement list that has not caught up to the committed import.
  await page.route("**/api/ledger/statements", request => request.fulfill({ json: [] }), { times: 1 });
  await submit.click();
  await receipt.getByText(receiptText, { exact: true }).waitFor();
  await page.getByRole("alert").getByText("The statement was saved, but Bank statements could not be loaded.").waitFor();
  const retryOpen = page.getByRole("button", { name: "Retry opening statement", exact: true });
  await retryOpen.press("Enter");
  await record.getByText("Supported CSV match", { exact: true }).waitFor();
  assert.equal(new URL(page.url()).hash, route.slice(1));
  assert.equal((await fixture.state()).statement.id, statement.id);
  check(`${fixture.kind}-csv-statement-list-retry-${width}px`, true);
  check(`${fixture.kind}-csv-receipt-and-recovery-${width}px`, true);
  return { statement, route };
}

async function matchStatementLine(page, line, memo, alternate) {
  await line.getByRole("button", { name: "Find match", exact: true }).click();
  await line.getByRole("combobox", { name: "Posted journal line" }).click();
  if (alternate) await page.getByRole("option", { name: alternate }).waitFor();
  await page.getByRole("option", { name: memo }).click();
  await line.getByRole("button", { name: "Match transaction", exact: true }).click();
  await line.getByText(/Matched/).waitFor();
}

async function manualStatementJourney(page, check, fixture, preparerCookie, reviewerCookie) {
  await asActor(page, preparerCookie, "/");
  await fillJuneStatement(page, fixture);
  const { statement, route } = await importReceiptJourney(page, check, fixture);
  const row = text => page.getByRole("listitem").filter({ hasText: text });
  await matchStatementLine(page, row("Supported CSV match"), fixture.candidate, fixture.alternate);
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
  await matchStatementLine(page, exception, fixture.feeMemo);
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
  const originalViewport = page.viewportSize();
  const desktop = originalViewport && originalViewport.width >= 768;
  try {
    for (const [index, fixture] of fixtures.entries()) {
      if (desktop) await page.setViewportSize(index === 0 ? { width: 1440, height: 900 } : { width: 375, height: 667 });
      await manualStatementJourney(page, check, fixture, preparerCookie, reviewerCookie);
    }
  } finally {
    if (desktop) await page.setViewportSize(originalViewport);
  }
}

export async function suggestedMatchJourney(page, check, fixture, preparerCookie, reviewerCookie, auditCount) {
  await asActor(page, preparerCookie, "/");
  await fillJuneStatement(page, fixture);
  await page.getByRole("button", { name: "Import statement", exact: true }).click();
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
  check("statement-used-journal-rejected-at-confirmation-and-preview", true);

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
  check("statement-confirm-reload-manual-review-and-separate-close", true);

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

export async function checkHostedPayout({ origin, cookie, reviewerCookie, controllerCookie, fixture, statements, bankRules, suggestions, runAch, runJournalCsv }) {
  const runtime = "/certification-browser/probe.mjs";
  const { verifyBrowser } = await import(runtime);
  return verifyBrowser({ origin, cookie, scenario: "ledgerwell-bank-and-card-reconciliation" }, async (page, check) => {
    // The hosted receipt has a limited assertion budget. Keep all checks and report each journey's result.
    const assertStep = (name, passed) => assert.equal(passed, true, name);
    async function run(name, journey) {
      await journey(assertStep);
      check(name, true);
    }
    await run("payout-and-fee-drilldown", verify => payoutBrowserJourney(page, verify, fixture));
    await manualStatementJourneys(page, (name, passed) => {
      assertStep(name, passed);
      if (name.includes("-csv-receipt-and-recovery-")) check(name, passed);
    }, statements, cookie, reviewerCookie);
    check("manual-statement-matching-and-close", true);
    await run("bank-rule-review-and-approval", verify => bankRuleJourney(page, verify, bankRules, controllerCookie, cookie));
    await run("suggested-statement-matches", verify => suggestedMatchJourney(page, verify, suggestions, cookie, reviewerCookie));
    await run("ach-allocation-and-reconciliation", verify => achBatchJourney(page, verify, runAch, cookie));
    await run("journal-csv-import-and-review", verify => journalCsvBrowserJourney(page, verify, runJournalCsv));
  });
}
