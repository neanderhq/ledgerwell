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
  check(fixture.kind + "-csv-manual-match-and-unresolved-exception", true);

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

export async function checkHostedPayout({ origin, cookie, reviewerCookie, fixture, statements }) {
  const runtime = "/certification-browser/probe.mjs";
  const { verifyBrowser } = await import(runtime);
  return verifyBrowser({ origin, cookie, scenario: "ledgerwell-bank-and-card-reconciliation" }, async (page, check) => {
    await payoutBrowserJourney(page, check, fixture);
    for (const statement of statements) await manualStatementJourney(page, check, statement, cookie, reviewerCookie);
  });
}
