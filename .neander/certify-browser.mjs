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
    "manual-journal-unbalanced-save-sends-no-draft-request");

  // Dropping the extra credit would leave an otherwise balanced journal.
  await credit.fill("25.00");
  await otherCredit.fill("1.00");
  await expectRejectedSave(page.getByText("Line 1. Enter either a debit or a credit on this line.", { exact: true }),
    "manual-journal-two-sided-save-sends-no-draft-request");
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
  await details.getByText("Draft", { exact: true }).first().waitFor();
  const post = details.getByRole("button", { name: "Post journal", exact: true });
  assert.equal(await post.count(), 0);
  await details.getByRole("columnheader", { name: "Debit", exact: true }).waitFor();
  await details.getByRole("columnheader", { name: "Credit", exact: true }).waitFor();
  const debitRow = details.getByRole("row").filter({ hasText: "Operating cash" });
  const creditRow = details.getByRole("row").filter({ hasText: "Contributed capital" });
  assert.deepEqual((await debitRow.getByRole("cell").allTextContents()).slice(-2), ["$25.00", "—"]);
  assert.deepEqual((await creditRow.getByRole("cell").allTextContents()).slice(-2), ["—", "$25.00"]);
  await expectTotal(details.getByRole("region", { name: "Journal totals" }), "Difference", "$0.00");
  check("manual-journal-draft-persists-with-separate-columns", true);

  await asActor(page, reviewerCookie, recordPath);
  const [posted] = await Promise.all([postResponse("post"), post.click()]);
  assert.equal(posted.status(), 200);
  await details.getByText("Posted", { exact: true }).first().waitFor();
  await page.reload();
  await details.getByText("Posted", { exact: true }).first().waitFor();
  check("manual-journal-separate-reviewer-posts", true);
}

async function importJuneStatement(page, check, fixture, preparerCookie) {
  await asActor(page, preparerCookie, "/");
  const openNavigation = page.getByRole("button", { name: "Open navigation", exact: true });
  const importStatement = page.getByRole("button", { name: "Import bank CSV", exact: true });
  await openNavigation.or(importStatement).first().waitFor();
  if (await openNavigation.isVisible()) await openNavigation.click();
  await importStatement.click();
  await page.getByRole("combobox", { name: "Bank or card account" }).click();
  await page.getByRole("option", { name: fixture.name, exact: true }).click();

  const preview = page.getByRole("region", { name: "Statement preview" });
  async function previewCsv({ start, end, opening, closing, name, buffer }) {
    for (const [label, value] of [
      ["Opening date", start], ["Closing date", end],
      ["Opening balance", opening], ["Closing balance", closing],
    ]) await page.getByLabel(label).fill(value);
    await page.getByLabel("Bank CSV").setInputFiles({ name, mimeType: "text/csv", buffer });
    await page.getByRole("button", { name: "Preview statement", exact: true }).click();
    await preview.waitFor();
  }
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
    await previewCsv({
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
  await previewCsv({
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
  check(fixture.kind + "-csv-normalized-preview-without-writes", true);
  await page.getByRole("button", { name: "Confirm import", exact: true }).click();
  await page.getByText(/Statement imported/).waitFor();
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
  await importJuneStatement(page, check, fixture, preparerCookie);
  const { statement, detail: imported } = await fixture.state();
  assert.deepEqual(imported.lines.map(line => line.amount_cents).sort(),
    fixture.expectedLines.map(([, , amount]) => String(Number(amount) * 100)).sort());
  check(fixture.kind + "-csv-confirmed-once", true);
  const route = "/#statements/" + statement.id;
  await page.goto(route);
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

export async function suggestedMatchJourney(page, check, fixture, preparerCookie, reviewerCookie, auditCount) {
  await importJuneStatement(page, check, fixture, preparerCookie);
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
    await payoutBrowserJourney(page, check, fixture);
    await receiptsJourney(page, check, fixture.runReceipts, cookie, reviewerCookie);
    for (const statement of statements) await manualStatementJourney(page, check, statement, cookie, reviewerCookie);
    await bankRuleJourney(page, check, bankRules, controllerCookie, cookie);
    await suggestedMatchJourney(page, check, suggestions, cookie, reviewerCookie);
    await achBatchJourney(page, check, runAch, cookie);
    await journalCsvBrowserJourney(page, check, runJournalCsv);
    await manualJournalJourney(page, check, "Manual journal browser certification", cookie, reviewerCookie);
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
