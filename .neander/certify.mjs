import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { writeFile } from "node:fs/promises";
import { setTimeout as pause } from "node:timers/promises";

export async function checkOpeningBalances(request, { controller, preparer, reviewer }, saveInBrowser) {
  const accounts = [
    { code: "1061", name: "Migration operating cash", kind: "asset", bankAccount: true },
    { code: "2161", name: "Migration card payable", kind: "liability", bankAccount: true },
    { code: "3061", name: "Migration capital", kind: "equity" },
  ];
  const balances = async date => {
    const results = await request("trial-balance?date=" + date, { actor: reviewer });
    return accounts.map(({ code }) => results.find(account => account.code === code)?.cents);
  };
  const journalIds = async () => (await request("journals", { actor: reviewer })).map(({ id }) => id).sort();
  const date = "2030-01-02";
  const zero = ["0", "0", "0"];
  const setupAccounts = [
    { code: "1062", name: "Fictional card clearing", kind: "asset", bankAccount: true },
    { code: "6061", name: "Fictional card fees", kind: "expense" },
    { code: "2361", name: "Fictional card sales tax", kind: "liability" },
  ];
  const before = await journalIds();
  await request("account", { actor: preparer, data: setupAccounts[0], status: 403 });
  for (const data of [...accounts, ...setupAccounts]) await request("account", { actor: controller, data, status: 201 });
  assert.deepEqual(await journalIds(), before, "Account creation adds no journal, including drafts");
  assert.deepEqual(await balances(date), zero, "Account creation leaves opening balances at zero");
  const entry = {
    id: randomUUID(), date, memo: "Fictional migration opening balances",
    lines: accounts.map(({ code }, index) => ({ account: code, amount: ["120.00", "-20.00", "-100.00"][index] })),
  };
  for (const actor of [preparer, reviewer]) {
    await request("opening-balance", { actor, data: entry, status: 403 });
  }
  await request("opening-balance", { actor: controller, data: { ...entry, lines: entry.lines.slice(0, 2) }, status: 400 });
  await request("opening-balance", { actor: controller, data: { ...entry, date: "2030-02-30" }, status: 400 });
  const controlLines = [{ account: "1100", amount: "100" }, { account: "2000", amount: "-100" }];
  await request("opening-balance", { actor: controller, data: { ...entry, lines: controlLines }, status: 400 });
  const accountList = await request("accounts", { actor: controller });
  const receiptsControl = accountList.find(account => account.unapplied_receipts);
  assert.ok(receiptsControl, "The workspace has an unapplied customer receipts control account");
  const tieOut = () => request("receivables-tie-out?date=" + date, { actor: reviewer });
  const originalTieOut = await tieOut();
  const receiptLines = [{ account: accounts[0].code, amount: "100" }, { account: receiptsControl.code, amount: "-100" }];
  const rejected = await request("opening-balance", {
    actor: controller, data: { ...entry, lines: receiptLines }, status: 400,
  });
  assert.equal(rejected.code, "receivables-control-account");
  await request("journal?id=" + entry.id, { actor: reviewer, status: 404 });
  assert.deepEqual(await tieOut(), originalTieOut, "A rejected opening balance leaves the receivables tie-out unchanged");

  const id = saveInBrowser ? await saveInBrowser({ entry, accounts, receiptsControl }) : entry.id;
  const data = { ...entry, id };
  if (saveInBrowser) {
    assert.deepEqual((await journalIds()).filter(journal => !before.includes(journal)), [id],
      "The browser saved exactly one opening-balance draft");
  }
  assert.deepEqual(await request("opening-balance", { actor: controller, data, status: 201 }), { id });
  assert.deepEqual(await request("opening-balance", { actor: controller, data, status: 201 }), { id });
  await request("draft", { actor: controller, data, status: 409 });
  const read = () => request("journal?id=" + id, { actor: reviewer });
  const saved = await read();
  const owner = await request("workspace", { actor: controller });
  assert.equal(saved.created_by, owner.uid);
  assert.equal(saved.book_date, date);
  assert.equal(saved.opening_balance, true);
  assert.equal(saved.posted_at, null);
  assert.deepEqual(await balances(date), zero, "Draft opening balances stay out of reports");
  await request("post", { actor: controller, data: { id }, status: 403 });
  await request("post", { actor: preparer, data: { id }, status: 403 });
  await request("post", { actor: reviewer, data: { id } });
  assert.ok((await read()).posted_at);
  assert.deepEqual(await balances("2030-01-01"), zero, "Posted balances respect the report date");
  assert.deepEqual(await balances(date), ["12000", "-2000", "-10000"]);
  assert.deepEqual(await tieOut(), originalTieOut, "Posting eligible opening balances preserves the receivables tie-out");

  const cardDraft = {
    id: randomUUID(), date, memo: "Fictional card clearing setup",
    lines: [
      { account: "1062", amount: "103.00" }, { account: "6061", amount: "2.00" },
      { account: "2361", amount: "-5.00" }, { account: "4000", amount: "-100.00" },
    ],
  };
  const denied = await request("draft", {
    actor: preparer, data: { ...cardDraft, lines: [{ account: "1100", amount: "100" }, cardDraft.lines[3]] }, status: 400,
  });
  assert.equal(denied.code, "receivables-control-account");
  await request("draft", { actor: preparer, data: cardDraft, status: 201 });
  const draft = await request("journal?id=" + cardDraft.id, { actor: reviewer });
  assert.equal(draft.opening_balance, false);
  assert.equal(draft.posted_at, null);
  assert.deepEqual(draft.lines.map(line => line.account), cardDraft.lines.map(line => line.account));
  await request("post", { actor: preparer, data: { id: cardDraft.id }, status: 403 });
  await request("post", { actor: reviewer, data: { id: cardDraft.id, revision: draft.revision } });
  assert.ok((await request("journal?id=" + cardDraft.id, { actor: reviewer })).posted_at);
  return { id, ownerId: owner.uid };
}

export async function postInvoiceFixture(request, reviewer, id) {
  const journal = await request("journal?id=" + id, { actor: reviewer });
  assert.equal(journal.is_invoice, true);
  assert.ok(journal.revision, "Invoice journal must include the reviewed revision");
  return request("post", { actor: reviewer, data: { id, revision: journal.revision } });
}

export async function checkStoreLocations(request, { controller, preparer, reviewer }, browser) {
  const date = "2028-02-02";
  const reportQuery = `financial-statements?from=${date}&through=${date}`;
  const read = (action, status = 200) => request(action, { actor: reviewer, status });
  const create = (action, data, status = 201) => request(action, { actor: preparer, data, status });
  const sales = [
    { name: "Fictional Harbor Store", memo: "Harbor store card sales", amount: "100.00", cents: "10000" },
    { name: "Fictional Hill Store", memo: "Hill store card sales", amount: "150.00", cents: "15000" },
  ];
  const saleDraft = (memo, location, amount) => ({ id: randomUUID(), date, memo, location, lines: [
    { account: "1150", amount }, { account: "4000", amount: "-" + amount, department: "FIN" },
  ] });
  const departments = await read("departments");
  await create("store-location", { name: "Preparer cannot create a store" }, 403);
  await request("store-location", { actor: reviewer, data: { name: "Reviewer cannot create a store" }, status: 403 });
  await request("store-locations", { status: 401 });
  const locations = [];
  for (const sale of sales) {
    locations.push(browser ? await browser.addLocation(sale.name)
      : await request("store-location", { actor: controller, data: { name: sale.name }, status: 201 }));
  }
  assert.deepEqual(await read("store-locations"), locations);
  assert.deepEqual(await read("departments"), departments, "Locations do not change the department taxonomy");
  const unknown = randomUUID();
  await create("draft", saleDraft("Unknown store sale", unknown, "99.00"), 400);
  await read(reportQuery + "&location=" + unknown, 404);
  const untagged = saleDraft("Untagged card sales", undefined, "25.00");
  await create("draft", untagged);
  await request("post", { actor: reviewer, data: { id: untagged.id } });
  assert.equal((await read("journal?id=" + untagged.id)).location, null);
  const journals = [];
  for (const [index, sale] of sales.entries()) {
    const location = locations[index];
    const draft = saleDraft(sale.memo, location.id, sale.amount);
    const id = browser ? await browser.save({ ...sale, date }) : (await create("draft", draft)).id;
    await create("draft", { ...draft, id });
    await create("draft", { ...draft, id, location: locations[1 - index].id }, 409);
    assert.equal((await read("journal?id=" + id)).location, location.id);
    await create("post", { id }, 403);
    assert.equal((await read(reportQuery + "&location=" + location.id)).netIncome, "0", "Drafts are excluded from location reports");
    if (browser) await browser.post(id, sale);
    else await request("post", { actor: reviewer, data: { id } });
    const posted = await read("journal?id=" + id);
    assert.ok(posted.posted_at);
    assert.equal(posted.location, location.id);
    journals.push(id);
  }
  for (const [index, sale] of sales.entries()) {
    const location = locations[index];
    const report = await read(reportQuery + "&location=" + location.id);
    assert.deepEqual(report.location, location);
    assert.equal(report.balanceSheet, null);
    assert.equal(report.netIncome, sale.cents);
    assert.equal((await read(reportQuery + "&department=FIN&location=" + location.id)).netIncome, sale.cents);
    assert.equal((await read(reportQuery + "&department=SAL&location=" + location.id)).netIncome, "0");
    await browser?.report(sale, date);
  }
  assert.equal((await read(reportQuery)).netIncome, "27500", "Company-wide statements include both stores and untagged sales");
  const reversal = { id: randomUUID(), source: journals[0], date: "2028-02-03" };
  await create("reverse", reversal);
  await request("post", { actor: reviewer, data: { id: reversal.id } });
  assert.equal((await read("journal?id=" + reversal.id)).location, locations[0].id);
  assert.equal((await read(`financial-statements?from=${date}&through=${reversal.date}&location=${locations[0].id}`)).netIncome, "0");
  return { locations, reportQuery, foreignDraft: untagged, date };
}

export async function checkStatementVoid(request, { controller, preparer, reviewer }, { voidInBrowser, reapproveInBrowser } = {}) {
  const statementCutoff = "2026-10-29";
  const closeDate = "2026-10-31";
  const account = "1057";
  const offset = "1058";
  for (const [code, name] of [[account, "Statement correction bank"], [offset, "Statement correction transfer"]]) {
    await request("account", { actor: controller, status: 201,
      data: { code, name, kind: "asset", bankAccount: code === account } });
  }
  const journal = randomUUID();
  await request("draft", { actor: preparer, status: 201, data: {
    id: journal, date: statementCutoff, memo: "Fictional bank transfer", lines: [{ account, amount: "5" }, { account: offset, amount: "-5" }],
  } });
  await request("post", { actor: reviewer, data: { id: journal } });

  const reference = "transfer-void-check";
  const statement = {
    id: randomUUID(), account, start: statementCutoff, end: statementCutoff, opening: "0", closing: "5",
    csv: `reference,date,description,amount\n${reference},${statementCutoff},Incorrect transfer memo,5`,
  };
  const corrected = { ...statement, id: randomUUID(), csv: statement.csv.replace("Incorrect transfer memo", "Corrected transfer memo") };
  const importBank = (data, status = 201) => request("bank-import", { actor: preparer, data, status });
  const read = id => request("statement?id=" + id, { actor: reviewer });
  const match = id => request("bank-match", { actor: preparer, data: { id, reference, journal, line: 1 } });
  const period = { actor: controller, data: { date: closeDate } };
  await request("bank-import", { actor: controller, data: statement, status: 201 });
  await match(statement.id);
  const reviewed = await read(statement.id);
  assert.equal(reviewed.lines[0].journal_id, journal);
  assert.match((await request("lock", { ...period, status: 409 })).message, /outstanding statements/);
  await importBank(corrected, 409);

  const reason = "The source file has the wrong transfer memo.";
  const data = { id: statement.id, reason, matchRevision: reviewed.matchRevision };
  await request("bank-void", { actor: preparer, data, status: 403 });
  assert.match((await request("bank-void", { actor: controller, data, status: 403 })).message, /void your statement/);
  assert.deepEqual(await read(statement.id), reviewed, "A controller cannot void their own current import");
  await request("bank-void", { actor: reviewer, data: { ...data, matchRevision: 0 }, status: 409 });
  if (voidInBrowser) await voidInBrowser(statement.id, reason);
  else await request("bank-void", { actor: reviewer, data });
  assert.deepEqual(await request("bank-void", { actor: reviewer, data }), { id: statement.id });

  const archived = await read(statement.id);
  assert.ok(archived.voidedAt);
  assert.equal(archived.voidedBy, (await request("workspace", { actor: reviewer })).uid);
  assert.equal(archived.voidReason, reason);
  assert.deepEqual(archived.lines, reviewed.lines, "Voiding retains the original statement rows and match evidence");
  await request("bank-reconcile", { actor: reviewer, data, status: 409 });
  await importBank({ ...corrected, id: statement.id }, 409);
  assert.equal((await request("bank-import", { actor: controller, data: corrected, status: 201 })).id, corrected.id);
  await match(corrected.id);
  const replacement = { id: corrected.id, matchRevision: (await read(corrected.id)).matchRevision };
  await request("bank-reconcile", { actor: reviewer, data: replacement });
  await request("bank-void", { actor: reviewer, data: { ...replacement, reason }, status: 409 });

  const reportPath = "reconciliation-report?id=" + corrected.id;
  const reviewPath = "reconciliation-review?id=" + corrected.id;
  const original = await request(reportPath, { actor: reviewer });
  const laterPosting = async (date, memo) => {
    const id = randomUUID();
    await request("draft", { actor: preparer, status: 201, data: {
      id, date, memo, lines: [{ account, amount: "1" }, { account: offset, amount: "-1" }],
    } });
    await request("post", { actor: reviewer, data: { id } });
    return id;
  };
  const later = await laterPosting("2026-10-30", "Fictional bank entry after the statement cutoff");
  assert.equal(await request(reviewPath, { actor: reviewer }), null, "A posting after the statement cutoff leaves its approval current");
  const firstLate = await laterPosting(statementCutoff, "Fictional additional bank entry");
  const stale = await request("lock", { ...period, status: 409 });
  assert.equal(stale.code, "stale-reconciliation", "A changed approved balance blocks the period lock");
  const firstReview = await request(reviewPath, { actor: reviewer });
  assert.equal(firstReview.approvedLedgerClose, "500");
  assert.equal(firstReview.report.ledgerClose, "600");
  assert.deepEqual(firstReview.report.outstanding.map(line => line.journal_id), [firstLate]);
  await request("bank-reconcile", { actor: reviewer, data: replacement });
  assert.equal((await request("lock", { ...period, status: 409 })).code, "stale-reconciliation",
    "Retrying the original approval does not approve newly posted activity");

  const batch = {
    id: randomUUID(), source: "Fictional bank review batch",
    csv: [
      "reference,date,memo,account,amount",
      `review-adjustment,${statementCutoff},Fictional bank review adjustment,${account},1`,
      `review-adjustment,${statementCutoff},Fictional bank review adjustment,${offset},-1`,
    ].join("\n"),
  };
  await request("batch-import", { actor: preparer, data: batch, status: 201 });
  await request("batch-post", { actor: reviewer, data: { id: batch.id } });
  const [secondLate] = await request("batch-detail?id=" + batch.id, { actor: reviewer });
  const approve = (reviewToken, actor = reviewer, status = 200) =>
    request("bank-reconcile", { actor, data: { ...replacement, reviewToken }, status });
  assert.equal((await approve(firstReview.reviewToken, reviewer, 409)).code, "reconciliation-review-changed");
  const current = await request(reviewPath, { actor: reviewer });
  assert.equal(current.report.ledgerClose, "700");
  assert.equal(current.report.unexplained, "0");
  assert.deepEqual(new Set(current.report.outstanding.map(line => line.journal_id)), new Set([firstLate, secondLate.id]));
  assert(!current.report.outstanding.some(line => line.journal_id === later));
  await request(reviewPath, { actor: preparer, status: 403 });
  await approve(current.reviewToken, preparer, 403);
  await request(reviewPath, { actor: controller, status: 403 });
  await approve(current.reviewToken, controller, 403);
  if (reapproveInBrowser) await reapproveInBrowser(corrected.id);
  else await approve(current.reviewToken);
  await approve(current.reviewToken);
  assert.equal(await request(reviewPath, { actor: reviewer }), null);
  assert.deepEqual(await request(reportPath, { actor: reviewer }), { ...current.report, reapproved: true });
  assert.deepEqual(await request(reportPath + "&view=original", { actor: reviewer }), original,
    "The original reconciliation report remains available after reapproval");
  const closingBalances = await request("trial-balance?date=" + closeDate, { actor: reviewer });
  assert.equal(closingBalances.find(row => row.code === account)?.cents, "800",
    "The period balance includes the posting after the statement cutoff, while the approved report remains at 700 cents");
  assert.deepEqual(await request("lock", period), { lockedThrough: closeDate },
    "The period closes using each statement cutoff even when the period balance is different");
  await approve(current.reviewToken, reviewer, 409);
  assert.deepEqual((await read(statement.id)).lines, archived.lines, "The replacement does not change the archived evidence");
  return statement.id;
}

export async function checkPayoutAndReceivables(request, { controller, preparer, reviewer }, reviewBrowser) {
  const reportDate = "2027-04-30";
  const payoutDate = "2027-04-15";
  const create = (action, data, status = 201) => request(action, { actor: preparer, data, status });
  const read = (action, status = 200) => request(action, { actor: reviewer, status });
  const posted = async (memo, lines) => {
    const id = randomUUID();
    await create("draft", { id, date: payoutDate, memo, lines });
    await request("post", { actor: reviewer, data: { id } });
    return id;
  };
  for (const account of [
    { code: "1017", name: "Settlement bank", kind: "asset", bank: true },
    { code: "1150", name: "Card clearing", kind: "asset", bank: false },
    { code: "6107", name: "Processing fees", kind: "expense", bank: false },
  ]) {
    await request("account", { actor: controller, data: { code: account.code, name: account.name, kind: account.kind, bankAccount: account.bank }, status: 201 });
  }
  const pair = (left, right, amount) => [{ account: left, amount }, { account: right, amount: "-" + amount }];
  const first = await posted("First card sale", pair("1150", "4000", "100"));
  const second = await posted("Second card sale", pair("1150", "4000", "150"));
  const fee = await posted("Card processing fee", pair("6107", "1150", "5"));
  const mismatched = await posted("Different card sale", pair("1150", "4000", "140"));
  const cash = await posted("Settled card payout", pair("1017", "1150", "245"));
  const laterCash = await posted("Second payout bank entry", pair("1017", "1150", "245"));
  const originalImport = { id: randomUUID(), account: "1017", start: "2027-04-01", end: reportDate, opening: "0.00", closing: "490.00",
    csv: "reference,date,description,amount\npayout-one,2027-04-15,Processor settlement,245\npayout-two,2027-04-16,Other deposit,245" };
  const statement = originalImport.id;
  await create("bank-import", originalImport);
  const detail = (id = statement) => read("statement?id=" + id);
  const choices = await read("payout-sources?" + new URLSearchParams({ id: statement, reference: "payout-one", journal: cash, line: "1" }));
  assert.equal(choices.account, "Card clearing");
  const sources = [{ id: first, line_no: 1 }, { id: second, line_no: 1 }, { id: fee, line_no: 2 }];
  assert.deepEqual(choices.sources.filter(source => sources.some(row => row.id === source.id)).map(row => row.amount_cents).sort(),
    ["-500", "10000", "15000"]);
  const payload = { id: statement, reference: "payout-one", journal: cash, line: 1, matchRevision: 0, payoutSources: sources };
  await create("bank-match", { ...payload, payoutSources: [sources[0], { id: mismatched, line_no: 1 }, sources[2]] }, 409);
  assert.equal((await detail()).matchRevision, 0);
  if (reviewBrowser) await reviewBrowser({ statement, cash, first, second, fee });
  else await create("bank-match", payload, 200);
  const reversal = { id: randomUUID(), source: first, date: payoutDate };
  await create("reverse", reversal);
  await request("post", { actor: reviewer, data: { id: reversal.id }, status: 409 });
  const matched = await detail();
  assert.equal(matched.lines[0].journal_id, cash);
  assert.deepEqual(matched.lines[0].payout_sources.map(row => row.id).sort(), [first, second, fee].sort());
  assert.equal(matched.lines[0].payout_sources.reduce((net, row) => net + BigInt(row.amount_cents), 0n), 24500n);
  await create("bank-match", payload, 200);
  assert.equal((await detail()).matchRevision, matched.matchRevision, "Repeating the save leaves allocation and revision unchanged");
  await create("bank-match", { ...payload, reference: "payout-two", journal: laterCash, matchRevision: matched.matchRevision }, 409);
  await create("bank-match", { id: statement, reference: "payout-one", journal: null, matchRevision: matched.matchRevision - 1 }, 409);
  await request("bank-match", { actor: controller, status: 409, data: { id: statement, reference: "payout-one", journal: null } });
  assert.deepEqual(await detail(), matched, "An older client cannot clear a newer grouped match without its revision");
  await create("bank-match", { id: statement, reference: "payout-one", journal: null, matchRevision: matched.matchRevision }, 200);
  const cleared = await detail();
  assert.equal(cleared.lines[0].journal_id, null);
  assert.equal(cleared.lines[0].payout_sources.length, 0);
  await create("bank-match", { ...payload, matchRevision: cleared.matchRevision }, 200);
  await create("bank-match", { id: statement, reference: "payout-two", journal: laterCash, line: 1 }, 200);
  const finished = await detail();
  assert.equal(finished.lines[1].journal_id, laterCash);
  assert.equal(finished.lines[1].payout_sources.length, 0);

  const corrected = { ...originalImport, id: randomUUID(),
    csv: originalImport.csv.replace("Processor settlement", "Corrected processor settlement") };
  await create("bank-import", corrected, 409);
  await request("bank-void", { actor: reviewer, data: {
    id: statement, matchRevision: finished.matchRevision, reason: "Correct the processor settlement description.",
  } });
  const archived = await detail();
  assert.ok(archived.voidedAt);
  assert.deepEqual(archived.lines, finished.lines, "Voiding preserves the grouped payout components and the other match");
  assert.equal((await create("bank-import", corrected)).id, corrected.id);
  await create("bank-match", { ...payload, id: corrected.id }, 200);
  await create("bank-match", { id: corrected.id, reference: "payout-two", journal: laterCash, line: 1 }, 200);
  const replacement = await detail(corrected.id);
  assert.deepEqual(replacement.lines[0].payout_sources, archived.lines[0].payout_sources,
    "The corrected import can reuse every grouped payout component");
  assert.equal(replacement.lines[0].journal_id, cash);
  assert.equal(replacement.lines[1].journal_id, laterCash);
  assert.deepEqual((await detail()).lines, archived.lines, "Rematching the replacement leaves the original history intact");
  await request("bank-reconcile", { actor: reviewer, data: { id: corrected.id, matchRevision: replacement.matchRevision } });
  await create("bank-match", { id: corrected.id, reference: "payout-one", journal: null, matchRevision: replacement.matchRevision }, 409);
  const nextPeriod = { id: randomUUID(), source: fee, date: "2027-05-01" };
  await create("reverse", nextPeriod);
  await request("post", { actor: reviewer, data: { id: nextPeriod.id } });
  const journals = await read("journals");
  assert.equal(journals.filter(row => [first, second, fee, cash].includes(row.id)).length, 4);
  assert(journals.find(row => row.id === cash).lines.some(line => line.account === "1017" && line.cents === "24500"));
  assert(journals.find(row => row.id === fee).lines.some(line => line.account === "6107" && line.cents === "500"));

  const invoice = { id: randomUUID(), kind: "receivable", counterparty: "Fictional Orchid Workshop", reference: "ORCHID-300", account: "4000",
    date: "2027-04-18", due: "2027-04-30", amount: "300.00" };
  const receipt = { id: randomUUID(), kind: "payment", item: invoice.id, account: "1000", date: "2027-04-21", amount: "200.00" };
  const credit = { id: randomUUID(), kind: "credit", item: invoice.id, account: "4000", date: "2027-04-22", amount: "25.00" };
  const beforeAR = BigInt((await read("trial-balance?date=" + reportDate)).find(row => row.code === "1100")?.cents ?? "0");
  for (const [action, data] of [["open-item", invoice], ["settlement", receipt], ["settlement", credit]]) {
    await create(action, data);
    if (action === "open-item") await postInvoiceFixture(request, reviewer, data.id);
    else await request("post", { actor: reviewer, data: { id: data.id } });
  }
  const aging = await read("open-items?date=" + reportDate);
  assert.equal(aging.find(row => row.id === invoice.id).outstanding_cents, "7500");
  const endingAR = BigInt((await read("trial-balance?date=" + reportDate)).find(row => row.code === "1100").cents);
  assert.equal(endingAR - beforeAR, 7500n);
  const trace = await read("journals");
  for (const [id, cents] of [[invoice.id, "30000"], [receipt.id, "-20000"], [credit.id, "-2500"]]) {
    assert(trace.find(row => row.id === id).lines.some(line => line.account === "1100" && line.cents === cents));
  }
  return { statement: corrected.id, cash, invoice: invoice.id, receipt: receipt.id, credit: credit.id };
}

function assertAgingMatchesReceivables(report) {
  const outstanding = report.items.filter(item => item.posted)
    .reduce((total, item) => total + BigInt(item.outstanding_cents), 0n);
  assert.equal(outstanding.toString(), report.accounts.find(account => account.code === "1100").balance,
    "Posted aging and the receivables control use the same snapshot");
}

export async function checkUnappliedReceipts(request, { controller, preparer, reviewer }, {
  first, second, lockedThrough, saveReceipt, saveAllocation, approveWhileReading,
} = {}) {
  // Hosted receipts close before the structured bill's November 2 GL date.
  const early = first ?? "2026-11-01";
  const late = second ?? "2026-12-31";
  const next = new Date(late + "T00:00:00Z");
  next.setUTCDate(next.getUTCDate() + 1);
  const exceptionDate = next.toISOString().slice(0, 10);
  const counterparty = "Fictional Indigo Workshop";
  const bank = "1050";
  const read = action => request(action, { actor: reviewer });
  const report = date => read("receivables-tie-out?date=" + date);
  const create = (action, data, status = 201) => request(action, { actor: preparer, data, status });
  const post = id => request("post", { actor: reviewer, data: { id } });
  const baseline = await report(early);
  const laterBaseline = await report(late);
  const [ar, control] = baseline.accounts;
  assert.equal(ar.code, "1100");
  for (const account of [...baseline.accounts, ...laterBaseline.accounts]) {
    assert.equal(account.difference, "0");
    if (!first && !second) assert.equal(account.balance, "0", "The hosted fixture starts with empty controls on these dates.");
  }
  await request("account", { actor: controller, data: {
    code: bank, kind: "asset", name: "Fictional receipts cash", bankAccount: true,
  }, status: 201 });

  const invoice = { id: randomUUID(), date: early, due: early, counterparty, reference: "INDIGO-120", kind: "receivable",
    account: "4000", amount: "120.00" };
  await create("open-item", invoice);
  await postInvoiceFixture(request, reviewer, invoice.id);
  const receipt = { id: randomUUID(), date: early, counterparty, reference: "INDIGO-50", account: bank, amount: "50.00" };
  if (saveReceipt) receipt.id = await saveReceipt(receipt);
  else await create("customer-receipt", receipt);
  await create("customer-receipt", receipt);
  assert.ok(!(await report(early)).receipts.some(row => row.id === receipt.id), "Unreviewed receipts stay out of the tie-out");
  await request("post", { actor: preparer, data: { id: receipt.id }, status: 403 });
  await post(receipt.id);
  if (!lockedThrough) {
    await request("lock", { actor: controller, data: { date: early } });
  }

  const assertBalances = async (date, open, unapplied, original) => {
    const result = await report(date);
    assert.equal(result.items.find(row => row.id === invoice.id).outstanding_cents, String(open));
    assertAgingMatchesReceivables(result);
    assert.equal(result.receipts.find(row => row.id === receipt.id).remaining, String(unapplied));
    for (const [index, expected] of [[0, open], [1, unapplied]]) {
      const account = result.accounts[index];
      assert.equal(BigInt(account.balance) - BigInt(original.accounts[index].balance), BigInt(expected));
      assert.equal(account.balance, account.ledger);
      assert.equal(account.difference, "0");
    }
    return result;
  };
  const before = await assertBalances(early, 12000, 5000, baseline);
  const approval = await request("workspace", { actor: reviewer });
  const other = { ...invoice, id: randomUUID(), counterparty: "Other fictional customer", reference: "OTHER-120",
    date: exceptionDate, due: exceptionDate };
  const allocation = { id: randomUUID(), receipt: receipt.id, invoice: invoice.id, date: late, amount: "30.00" };
  assert.match((await create("receipt-allocation", { ...allocation, amount: "51.00" }, 409)).message, /exceeds/);
  assert.match((await create("receipt-allocation", { ...allocation, date: lockedThrough ?? early }, 409)).message, /locked/);
  if (saveAllocation) allocation.id = await saveAllocation({ ...allocation, early });
  else await create("receipt-allocation", allocation);
  await assertBalances(late, 12000, 5000, laterBaseline);
  assert.match((await create("receipt-allocation", { ...allocation, id: randomUUID(), amount: "21.00" }, 409)).message, /exceeds/);
  await request("post", { actor: preparer, data: { id: allocation.id }, status: 403 });
  const approve = () => post(allocation.id);
  if (approveWhileReading) {
    await approveWhileReading(late, approve);
  } else {
    const [overlappingReport] = await Promise.all([report(late), approve()]);
    assertAgingMatchesReceivables(overlappingReport);
  }
  await create("receipt-allocation", allocation);
  await post(allocation.id);
  await create("receipt-allocation", { ...allocation, amount: "31.00" }, 409);
  const after = await assertBalances(late, 9000, 2000, laterBaseline);
  assert.deepEqual(await report(early), before, "The next-period allocation leaves the earlier tie-out unchanged.");
  const receiptJournal = await read("journal?id=" + receipt.id);
  assert.deepEqual(receiptJournal.lines.map(line => [line.account, line.cents]), [[bank, "5000"], [control.code, "-5000"]]);
  assert.equal(receiptJournal.posted_by, approval.uid);
  const allocationJournal = await read("journal?id=" + allocation.id);
  assert.deepEqual(allocationJournal.lines.map(line => [line.account, line.cents]), [[control.code, "3000"], [ar.code, "-3000"]]);
  assert.equal(allocationJournal.posted_by, approval.uid);
  assert.equal(allocationJournal.receipt_reviewer, approval.email);
  assert.deepEqual(allocationJournal.receipt_allocation, { receipt: receipt.id, receiptReference: receipt.reference,
    invoice: invoice.id, invoiceReference: invoice.reference });
  assert.deepEqual(after.activity.filter(row => row.id === allocation.id).map(row => [row.code,row.expected,row.ledger]),
    [[ar.code,"-3000","-3000"], [control.code,"-3000","-3000"]].sort(([a],[b]) => a.localeCompare(b)));
  await create("open-item", other);
  await postInvoiceFixture(request, reviewer, other.id);
  assert.match((await create("receipt-allocation", { ...allocation, id: randomUUID(), invoice: other.id, date: exceptionDate }, 400)).message, /same customer/);

  const small = { ...invoice, id: randomUUID(), reference: "INDIGO-10", amount: "10.00", date: exceptionDate, due: exceptionDate };
  await create("open-item", small);
  await postInvoiceFixture(request, reviewer, small.id);
  assert.match((await create("receipt-allocation", {
    ...allocation, id: randomUUID(), invoice: small.id, date: exceptionDate, amount: "11.00",
  }, 409)).message, /exceeds/);

  const adjustment = { id: randomUUID(), date: exceptionDate, memo: "Fictional unmatched receipts adjustment",
    lines: [{ account: bank, amount: "1.00" }, { account: control.code, amount: "-1.00" }] };
  await create("draft", adjustment);
  await post(adjustment.id);
  const unmatched = await report(exceptionDate);
  assert.equal(unmatched.accounts[1].difference, "-100");
  assert.deepEqual(unmatched.activity.find(row => row.id === adjustment.id), {
    id: adjustment.id, date: exceptionDate, memo: adjustment.memo, code: control.code,
    expected: "0", ledger: "100", difference: "-100", hasExpected: false, hasPosting: true,
  });
  return { early, late, exceptionDate, invoice, receipt, allocation, adjustment };
}

export async function checkSingleReceiptPayout(request, { preparer, reviewer }, { saveReceipt, reviewMatch } = {}) {
  const date = "2027-05-20";
  const through = "2027-05-31";
  const create = (action, data, status = 201) => request(action, { actor: preparer, data, status });
  const read = action => request(action, { actor: reviewer });
  const post = id => request("post", { actor: reviewer, data: { id } });
  const posted = async (memo, debit, credit, amount) => {
    const id = randomUUID();
    await create("draft", { id, date, memo, lines: [{ account: debit, amount }, { account: credit, amount: "-" + amount }] });
    await post(id);
    return id;
  };
  const invoice = { id: randomUUID(), kind: "receivable", counterparty: "Fictional Alder Studio",
    reference: "ALDER-CARD", account: "4000", date, due: through, amount: "2500.00" };
  await create("open-item", invoice);
  await postInvoiceFixture(request, reviewer, invoice.id);
  const receiptDraft = { id: randomUUID(), kind: "payment", item: invoice.id, date, amount: invoice.amount };
  await create("settlement", { ...receiptDraft, account: "1150" }, 400);
  await create("settlement", { ...receiptDraft, account: "1100", method: "card" }, 400);
  const receipt = saveReceipt ? await saveReceipt({ invoice, date, through }) :
    (await create("settlement", { ...receiptDraft, account: "1150", method: "card" })).id;
  const fee = await posted("Single receipt processing fee", "6107", "1150", "75.00");
  const wrongFee = await posted("Mismatched receipt fee", "6107", "1150", "70.00");
  const otherFee = await posted("Another fee for reuse check", "6107", "1150", "75.00");
  const cash = await posted("Single receipt net deposit", "1017", "1150", "2425.00");
  const otherCash = await posted("Another deposit for reuse check", "1017", "1150", "2425.00");
  const statement = randomUUID();
  await create("bank-import", { id: statement, account: "1017", start: "2027-05-01", end: through,
    opening: "490.00", closing: "5340.00",
    csv: "reference,date,description,amount\none-receipt,2027-05-20,Single invoice payout,2425.00\nreuse-receipt,2027-05-21,Separate payout,2425.00" });
  const detail = () => read("statement?id=" + statement);
  const choices = (reference, journal) =>
    read("payout-sources?" + new URLSearchParams({ id: statement, reference, journal, line: "1" }));
  const sources = [{ id: receipt, line_no: 2 }, { id: fee, line_no: 2 }];
  const payload = { id: statement, reference: "one-receipt", journal: cash, line: 1, matchRevision: 0, payoutSources: sources };
  assert.equal((await choices(payload.reference, cash)).sources.some(source => source.id === receipt), false);
  assert.match((await create("bank-match", payload, 409)).message, /no longer available/);
  await post(receipt);
  assert.ok((await choices(payload.reference, cash)).sources.some(source => source.id === receipt));
  assert.match((await create("bank-match", { ...payload, payoutSources: [sources[0], { id: wrongFee, line_no: 2 }] }, 409)).message,
    /must equal the bank deposit/);
  assert.equal((await detail()).matchRevision, 0);

  if (reviewMatch) await reviewMatch({ statement, receipt, invoice, cash, fee });
  else await create("bank-match", payload, 200);
  const matched = await detail();
  const first = matched.lines.find(line => line.reference === payload.reference);
  assert.equal(first.journal_id, cash);
  assert.deepEqual(first.payout_sources.map(({ id, line_no }) => ({ id, line_no })).sort((a, b) => a.id.localeCompare(b.id)),
    sources.toSorted((a, b) => a.id.localeCompare(b.id)));
  assert.equal(first.payout_sources.reduce((sum, row) => sum + BigInt(row.amount_cents), 0n), BigInt(first.amount_cents));
  assert.equal((await choices("reuse-receipt", otherCash)).sources.some(source => source.id === receipt), false);
  assert.match((await create("bank-match", { ...payload, reference: "reuse-receipt", journal: otherCash,
    matchRevision: matched.matchRevision, payoutSources: [sources[0], { id: otherFee, line_no: 2 }] }, 409)).message, /no longer available/);

  const journalsBefore = await read("journals");
  assert.deepEqual(journalsBefore.find(row => row.id === receipt).allocations,
    [{ id: invoice.id, reference: invoice.reference, cents: "250000" }]);
  const aging = await read("open-items?date=" + through);
  assert.equal(aging.find(row => row.id === invoice.id).outstanding_cents, "0");
  await create("bank-match", { id: statement, reference: payload.reference, journal: null, matchRevision: matched.matchRevision }, 200);
  const cleared = await detail();
  const clearedLine = cleared.lines.find(line => line.reference === payload.reference);
  assert.equal(clearedLine.journal_id, null);
  assert.deepEqual(clearedLine.payout_sources, []);
  await create("bank-match", { ...payload, matchRevision: cleared.matchRevision }, 200);
  const rematched = await detail();
  assert.deepEqual(rematched.lines, matched.lines);
  await create("bank-match", { ...payload, matchRevision: cleared.matchRevision }, 200);
  assert.deepEqual(await detail(), rematched);
  assert.deepEqual(await read("journals"), journalsBefore, "Matching, clearing and rematching leave posted journals intact");
  return statement;
}

export async function checkSavedReconciliation(request, { controller, preparer, reviewer }, checkNoApprovalAudit) {
  const cashAccount = "1019";
  await request("account", { actor: controller, data: {
    code: cashAccount, name: "Close report bank", kind: "asset", bankAccount: true,
  }, status: 201 });
  const create = (action, data, status = 201) => request(action, { actor: preparer, data, status });
  const post = async (memo, date, amount) => {
    const id = randomUUID();
    const offset = amount.startsWith("-") ? amount.slice(1) : "-" + amount;
    await create("draft", { id, date, memo, lines: [{ account: cashAccount, amount }, { account: "3000", amount: offset }] });
    await request("post", { actor: reviewer, data: { id } });
    return id;
  };
  const deposit = await post("Fictional matched deposit", "2027-04-10", "60.00");
  const check = await post("Fictional check in transit", "2027-04-25", "-20.00");
  async function matchForClose({ start, end, opening, closing, date, description, amount, journal, reference }) {
    const id = randomUUID();
    await create("bank-import", {
      id, account: cashAccount, start, end, opening, closing,
      csv: "reference,date,description,amount\n" + [reference, date, description, amount].join(","),
    });
    await request("bank-reconcile", { actor: reviewer, data: { id, matchRevision: 0 }, status: 409 });
    await create("bank-match", { id, reference, journal, line: 1 }, 200);
    const statement = await request("statement?id=" + id, { actor: reviewer });
    return { id, matchRevision: statement.matchRevision };
  }
  const approve = (data, status = 200) => request("bank-reconcile", { actor: reviewer, data, status });
  const aprilApproval = await matchForClose({ start: "2027-04-01", end: "2027-04-30", opening: "100", closing: "160",
    date: "2027-04-10", description: "Deposit", amount: "60", journal: deposit, reference: "first-deposit" });
  const first = aprilApproval.id;
  const read = (id, status = 200) => request("reconciliation-report?id=" + id, { actor: reviewer, status });
  const statement = async () => (await request("statements", { actor: reviewer })).find(row => row.id === first);
  assert.equal((await statement()).unmatched, 0, "All bank transactions are matched before approval");
  const conflict = await approve(aprilApproval, 409);
  assert.equal(conflict.message, "Resolve the unexplained ledger difference before reconciling.");
  assert.equal((await statement()).reconciled_at, null, "The discrepancy leaves the statement open");
  await read(first, 404);
  await checkNoApprovalAudit?.(first);

  await post("Fictional report opening balance", "2027-03-31", "100.00");
  await approve(aprilApproval);
  assert.ok((await statement()).reconciled_at, "The statement closes once the difference is explained");
  const april = await read(first);
  assert.deepEqual([april.statementClose, april.ledgerClose, april.outstandingNet, april.unexplained], ["16000", "14000", "-2000", "0"]);
  assert.equal(april.matched[0].journal_id, deposit);
  assert.deepEqual(april.outstanding.map(line => [line.journal_id, line.cents]), [[check, "-2000"]]);
  await request("reconciliation-report?id=" + first, { actor: preparer, status: 403 });
  await request("reconciliation-export?id=" + first, { status: 401 });

  const mayApproval = await matchForClose({ start: "2027-05-01", end: "2027-05-31", opening: "160", closing: "140",
    date: "2027-05-04", description: "Check cleared", amount: "-20", journal: check, reference: "later-check" });
  await approve(mayApproval);
  const second = mayApproval.id;
  const may = await read(second);
  assert.equal(may.matched[0].journal_id, check);
  assert.deepEqual([may.statementClose, may.ledgerClose, may.outstandingNet, may.unexplained], ["14000", "14000", "0", "0"]);
  assert.deepEqual(may.outstanding, []);
  assert.deepEqual(await read(first), april, "Later matching cannot change the earlier close report");
  return { first, second, check };
}

export async function manualStatementFixtures(request, { controller, preparer, reviewer }) {
  const fixtures = [];
  for (const [account, kind, amount, fee, closing] of [
    ["1024", "asset", "60", "-8", "52"], ["2016", "liability", "-34", "-5", "-39"],
  ]) {
    const name = "Fictional June " + kind;
    await request("account", { actor: controller, data: { code: account, name, kind, bankAccount: true }, status: 201 });
    const draft = async (day, memo, cash, offset, actor = preparer) => {
      const id = randomUUID();
      const inverse = cash.startsWith("-") ? cash.slice(1) : "-" + cash;
      await request("draft", { actor, data: {
        id, memo, date: day, lines: [{ account, amount: cash }, { account: offset, amount: inverse }],
      }, status: 201 });
      return id;
    };
    const posted = async (day, memo, cash, offset) => {
      const id = await draft(day, memo, cash, offset);
      await request("post", { actor: reviewer, data: { id } });
      return id;
    };
    const candidate = name + " supported match", alternate = name + " same amount";
    const matchedJournal = await posted("2027-06-10", candidate, amount, "3000");
    await posted("2027-06-11", alternate, amount, "3000");
    const feeMemo = name + " correcting fee";
    const split = kind === "asset";
    const csv = split
      ? `Transaction ID,Posted Date,Details,Debit Amount,Credit Amount\nmatch,2027/06/10,Supported CSV match,,${amount}\nfee,16/06/2027,Unposted fee exception,${fee.slice(1)},`
      : `reference,date,description,amount\nmatch,2027-06-10,Supported CSV match,${amount}\nfee,2027-06-16,Unposted fee exception,${fee}`;
    const statements = async () => (await request("statements", { actor: reviewer })).filter(row => row.account_code === account);
    if (split) {
      const input = { id: randomUUID(), account, start: "2027-06-01", end: "2027-06-30",
        opening: "0", closing, csv, csvFormat: "debit-negative" };
      assert.match((await request("bank-import-preview", { actor: preparer, status: 400,
        data: { ...input, csv: csv.replace("2027/06/10", "06/10/2027") } })).message, /ambiguous/);
      assert.match((await request("bank-import-preview", { actor: preparer,
        data: { ...input, closing: "51" } })).problem, /do not tie/);
      assert.deepEqual(await statements(), [], "Rejected previews left no statement");
    }
    fixtures.push({
      account, name, kind, candidate, alternate, feeMemo, fee, closing, csv, split,
      expectedLines: [["match", "2027-06-10", amount], ["fee", "2027-06-16", fee]],
      statements,
      async state() {
        const rows = await statements();
        assert.equal(rows.length, 1, "The browser confirmed exactly one statement");
        const [statement] = rows;
        return request("statement?id=" + statement.id, { actor: reviewer }).then(detail => ({ statement, detail }));
      },
      matchedJournal,
      async draftOther(memo) {
        const id = await draft("2027-06-16", memo, "-1", "6107", reviewer);
        await request("post", { actor: reviewer, data: { id }, status: 403 });
      },
      available: id => request("bank-candidates?id=" + id + "&reference=fee", { actor: preparer }),
      async rejectPendingMatch(id, journal, matchRevision) {
        const result = await request("bank-match", {
          actor: preparer, status: 409, data: { id, reference: "fee", journal, line: 1, matchRevision },
        });
        assert.equal(result.message, "Choose an available posted line with the same amount.");
      },
      report: id => request("reconciliation-report?id=" + id, { actor: reviewer }),
    });
  }
  return fixtures;
}

export async function statementExclusionFixture(request, { controller, preparer, reviewer }) {
  const account = "1054", name = "Fictional duplicate review", opening = "8615.00", closing = "8465.00";
  const start = "2027-06-01", end = "2027-06-30", date = "2027-06-16";
  const reason = "Duplicate debit confirmed against the statement";
  const headers = ["reference", "date", "description", "amount"];
  const duplicate = ["duplicate-debit", date, "  Fictional debit  ", "-150.00"];
  const csv = [headers.join(","), ["debit", date, "Fictional debit", "-150.00"].join(","), duplicate.join(",")].join("\n");
  await request("account", { actor: controller, status: 201, data: { code: account, name, kind: "asset", bankAccount: true } });
  const input = { id: randomUUID(), account, start, end, opening, closing, csv, csvFormat: "signed" };
  const preview = data => request("bank-import-preview", { actor: preparer, data });
  const confirm = (data, status = 201) => request("bank-import", { actor: preparer, data, status });
  const statements = async () => (await request("statements", { actor: reviewer })).filter(row => row.account_code === account);
  const original = await preview(input);
  assert.equal(original.movement, "-30000");
  assert.equal(original.difference, "-15000");
  assert.match((await confirm({ ...input, previewHash: original.hash }, 409)).message, /do not tie/);

  const priorId = randomUUID();
  await confirm({
    id: priorId, account, start: "2027-05-01", end: "2027-05-31", opening: "8765.00", closing: opening,
    csv: [headers.join(","), [duplicate[0], "2027-05-16", "Prior statement debit", duplicate[3]].join(",")].join("\n"),
  });
  const balancedWithDuplicate = { ...input, closing: "8315.00" };
  const conflict = await preview(balancedWithDuplicate);
  assert.equal(conflict.difference, "0");
  assert.match(conflict.problem, /already present on another statement/);
  assert.deepEqual(conflict.lines.map(row => [row.row, row.referenceConflict]), [[2, false], [3, true]]);
  assert.match((await confirm({ ...balancedWithDuplicate, previewHash: conflict.hash }, 409)).message, /already present on another statement/);

  const exclusions = [{ row: 3, reason }];
  const corrected = await preview({ ...input, exclusions });
  assert.equal(corrected.difference, "0");
  assert.equal(corrected.problem, null);
  assert.match((await confirm({ ...input, exclusions: [{ row: 3, reason: " " }], previewHash: corrected.hash }, 400)).message, /reason/);
  assert.match((await confirm({ ...input, exclusions, closing: "8466.00", previewHash: corrected.hash }, 409)).message, /do not tie/);
  assert.match((await confirm({ ...input, exclusions: [{ row: 3, reason: "Changed reason" }], previewHash: corrected.hash }, 409)).message, /preview/i);
  assert.deepEqual((await statements()).map(row => row.id), [priorId]);
  async function verifyImport(data, id) {
    assert.equal((await confirm(data)).id, id, "A retry returns the original import");
    const rows = (await statements()).filter(row => row.id !== priorId);
    assert.deepEqual(rows.map(row => [row.id, row.closing_cents, row.unmatched]), [[id, "846500", 1]]);
    const detail = await request("statement?id=" + id, { actor: reviewer });
    assert.deepEqual(detail.lines.map(line => [line.reference, line.amount_cents, line.journal_id]), [["debit", "-15000", null]]);
    assert.deepEqual(detail.importExclusions, { headers, rows: [{
      row: 3, reference: duplicate[0], date, label: duplicate[2].trim(), cents: "-15000", reason, cells: duplicate,
    }] });
    const prior = await request("statement?id=" + priorId, { actor: reviewer });
    assert.deepEqual(prior.lines.map(line => [line.reference, line.amount_cents, line.journal_id]), [[duplicate[0], "-15000", null]]);
    const journals = await request("journals", { actor: reviewer });
    assert.ok(journals.every(journal => journal.lines.every(line => line.account !== account)), "Import created no journal entries");
  }
  return {
    name, start, end, date, opening, closing, csv, reason, verifyImport,
    async confirmByApi() {
      const data = { ...input, exclusions, previewHash: corrected.hash };
      const { id } = await confirm(data);
      await verifyImport(data, id);
    },
  };
}

export async function suggestedMatchFixture(request, { controller, preparer, reviewer }) {
  const account = "1053", name = "Fictional suggestion review";
  await request("account", { actor: controller, status: 201, data: { code: account, name, kind: "asset", bankAccount: true } });
  async function post(date, memo, amount) {
    const id = randomUUID();
    await request("draft", { actor: preparer, status: 201, data: {
      id, date, memo, lines: [{ account, amount }, { account: "3000", amount: String(-Number(amount)) }],
    } });
    await request("post", { actor: reviewer, data: { id } });
    return id;
  }
  const unique = await post("2027-06-10", "Same-day receipt journal", "60");
  const manualMemo = "First same-day duplicate journal";
  const manual = await post("2027-06-12", manualMemo, "25");
  const duplicate = await post("2027-06-12", "Second same-day duplicate journal", "25");
  await post("2027-06-14", "Different-day journal", "12");
  const closing = "89";
  const csv = [
    "reference,date,description,amount",
    "unique,2027-06-10,Same-day receipt,60",
    "ambiguous,2027-06-12,Ambiguous deposit,25",
    "different-day,2027-06-15,Different-day deposit,12",
    "fee,2027-06-16,Missing fee,-8",
  ].join("\n");
  const detail = id => request("statement?id=" + id, { actor: reviewer });
  const statements = async () => (await request("statements", { actor: reviewer })).filter(row => row.account_code === account);
  const confirm = (data, status) => request("bank-match-confirm", { actor: preparer, data, status });
  const close = (id, matchRevision, actor, status) => request("bank-reconcile", { actor, data: { id, matchRevision }, status });
  async function useElsewhere() {
    const id = randomUUID();
    await request("bank-import", { actor: preparer, status: 201, data: { id, account,
      start: "2027-07-01", end: "2027-07-31", opening: closing, closing: "149",
      csv: "reference,date,description,amount\nother-period,2027-07-08,Later receipt,60",
    } });
    const data = { id, reference: "other-period", journal: unique, line: 1, matchRevision: 0 };
    await request("bank-match", { actor: preparer, data });
    return () => request("bank-match", { actor: preparer, data: { ...data, journal: null, matchRevision: 1 } });
  }
  return {
    name, kind: "suggested-match", closing, csv, unique, manual, manualMemo, duplicate, detail, statements, confirm, useElsewhere,
    expectedLines: [
      ["unique", "2027-06-10", "60"], ["ambiguous", "2027-06-12", "25"],
      ["different-day", "2027-06-15", "12"], ["fee", "2027-06-16", "-8"],
    ],
    earlyReconcile: async (id, revision) => {
      await close(id, revision, preparer, 403);
      const failure = await close(id, revision, reviewer, 409);
      assert.equal(failure.message, "Match every bank transaction and resolve the statement difference.");
    },
    async postRemaining() {
      const differentDay = await post("2027-06-15", "Same-day correction", "12");
      const fee = await post("2027-06-16", "Posted bank fee", "-8");
      return [{ reference: "different-day", journal: differentDay, line: 1 }, { reference: "fee", journal: fee, line: 1 }];
    },
  };
}

const account = "1051";
const accountName = "Fictional recurring deposits";
const memo = "Fictional monthly deposit";

export async function bankRuleFixtures(request, { controller, preparer, reviewer }) {
  await request("account", { actor: controller, status: 201,
    data: { code: account, name: accountName, kind: "asset", bankAccount: true } });
  async function posted(date, description, amount) {
    const id = randomUUID();
    await request("draft", { actor: preparer, status: 201, data: { id, date, memo: description,
      lines: [{ account, amount }, { account: "4000", amount: "-" + amount }] } });
    await request("post", { actor: reviewer, data: { id } });
    return id;
  }
  const first = await posted("2027-09-08", memo, "40.00");
  const second = await posted("2027-10-08", memo, "50.00");
  await posted("2027-10-14", memo, "15.00");
  await posted("2027-10-15", memo, "15.00");
  await posted("2027-10-19", memo, "7.00");
  const adjustment = await posted("2027-10-23", "Fictional adjustment", "3.00");
  const periods = [
    { start: "2027-09-01", end: "2027-09-30", opening: "0", closing: "50", journal: first, reference: "repeat-sep",
      rows: "repeat-sep,2027-09-09,Recurring deposit,40\nexception,2027-09-15,Extra deposit,10", difference: "$10.00" },
    { start: "2027-10-01", end: "2027-10-31", opening: "50", closing: "125", journal: second, reference: "repeat-oct",
      rows: "repeat-oct,2027-10-09,RECURRING   DEPOSIT,50\nambiguous,2027-10-15,Recurring deposit,15\nstale-oct,2027-10-20,Recurring deposit,7\nother-oct,2027-10-23,Other deposit,3",
      difference: "$22.00" },
  ];
  const importPeriod = async period => {
    const id = randomUUID();
    await request("bank-import", { actor: preparer, status: 201, data: { id, account, start: period.start, end: period.end,
      opening: period.opening, closing: period.closing, csv: "reference,date,description,amount\n" + period.rows } });
    return id;
  };
  const detail = id => request("statement?id=" + id, { actor: reviewer });
  const addCompetingJournal = () => posted("2027-10-20", memo, "7.00");
  const matchOther = id => request("bank-match", { actor: reviewer, data: {
    id, reference: "other-oct", journal: adjustment, line: 1, matchRevision: 0,
  } });
  async function closeFirst(id) {
    const revision = (await detail(id)).matchRevision;
    await request("bank-reconcile", { actor: preparer, status: 403, data: { id, matchRevision: revision } });
    await request("bank-reconcile", { actor: reviewer, status: 409, data: { id, matchRevision: revision } });
    const extra = await posted("2027-09-15", "Fictional extra deposit", "10.00");
    await request("bank-match", { actor: preparer, data: { id, reference: "exception", journal: extra, line: 1, matchRevision: revision } });
    await request("bank-reconcile", { actor: reviewer, data: { id, matchRevision: (await detail(id)).matchRevision } });
    assert.equal((await request("reconciliation-report?id=" + id, { actor: reviewer })).unexplained, "0");
  }
  return { accountName, memo, periods, importPeriod, detail, closeFirst, addCompetingJournal, matchOther };
}

export async function checkHostedAch(request, { controller, preparer, reviewer }, browser) {
  const account = "1049", date = "2027-08-12", through = "2027-08-31";
  const name = "Fictional ACH settlements", customer = "Fictional ACH tester customer";
  const create = (action, data, status = 201) => request(action, { actor: preparer, data, status });
  const post = id => request("post", { actor: reviewer, data: { id } });
  const invoices = [];
  await request("account", { actor: controller, status: 201,
    data: { code: account, name, kind: "asset", bankAccount: true } });
  for (const [reference, amount] of [["Hosted-ACH-100", "100.00"], ["Hosted-ACH-150", "150.00"]]) {
    const item = randomUUID();
    await create("open-item", { id: item, kind: "receivable", counterparty: customer,
      reference, account: "4000", date, due: through, amount });
    await postInvoiceFixture(request, reviewer, item);
    invoices.push({ item, amount, reference });
  }
  const allocations = invoices.map(({ item, amount }) => ({ item, amount }));
  const newBatch = { id: randomUUID(), account, date, allocations };
  await create("batch-ach", { ...newBatch, allocations: [{ ...allocations[0], amount: "101.00" }, allocations[1]] }, 409);
  const id = browser ? await browser.saveDraft({ date, through, name, customer, invoices }) : newBatch.id;
  const batch = { ...newBatch, id };
  if (!browser) await create("batch-ach", batch);
  await create("batch-ach", { ...batch, allocations: [...allocations].reverse() });
  await create("batch-ach", { ...batch, id: randomUUID() }, 409);
  await request("post", { actor: preparer, status: 403, data: { id } });
  await post(id);
  const july = await request("open-items?date=" + through, { actor: reviewer });
  for (const { item } of invoices) assert.equal(july.find(row => row.id === item).outstanding_cents, "0");
  const cash = await request("journal?id=" + id, { actor: reviewer });
  assert.deepEqual(cash.lines.filter(line => line.account === account).map(line => line.cents), ["25000"]);
  assert.deepEqual(cash.allocations.map(row => row.id).sort(), invoices.map(row => row.item).sort());

  const statement = randomUUID();
  const reference = "cert-ach", description = "Fictional ACH receipt";
  await create("bank-import", { id: statement, account, start: "2027-08-01", end: through,
    opening: "0.00", closing: "250.00", csv: `reference,date,description,amount\n${reference},${date},${description},250.00` });
  if (browser) {
    await browser.matchAndReconcile({ statement, reference, description, journal: id, date, memo: cash.memo });
  } else {
    const candidates = await request(`bank-candidates?id=${statement}&reference=${reference}`, { actor: preparer });
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].id, id);
    await create("bank-match", { id: statement, reference, journal: id, line: candidates[0].line_no }, 200);
  }
  const matched = await request("statement?id=" + statement, { actor: reviewer });
  assert.deepEqual(matched.lines.map(line => [line.reference, line.amount_cents, line.journal_id]), [[reference, "25000", id]]);
  if (!browser) await request("bank-reconcile", { actor: reviewer, data: { id: statement, matchRevision: matched.matchRevision } });
  const saved = await request("reconciliation-report?id=" + statement, { actor: reviewer });
  assert.equal(saved.unexplained, "0");
  return { id, invoices };
}

export async function checkStructuredBills(request, { controller, preparer, reviewer }, { saveInBrowser, creditInBrowser } = {}) {
  const suffix = randomUUID().slice(0, 8);
  const supplier = "Fictional office supplier " + suffix;
  const invoiceDate = "2026-09-15", postingDate = "2026-11-02", asOf = "2026-11-16";
  const reference = "BILL-" + suffix, secondReference = reference + "-2";
  const lines = [
    { account: "6100", amount: "20.01", department: "OPS" },
    { account: "6100", amount: "10.09", department: "FIN" },
    { account: "5000", amount: "5.00", department: null },
  ];
  const first = { id: randomUUID(), kind: "payable", counterparty: supplier, reference, invoiceDate, postingDate, termsDays: 60, lines };
  const read = action => request(action, { actor: reviewer });
  const create = (data, status = 201, actor = preparer) => request("open-item", { actor, data, status });
  const aging = date => read("open-items?date=" + date);
  const findSupplier = async () => {
    const matches = (await read("suppliers")).filter(row => row.name === supplier);
    assert.equal(matches.length, 1, "Both drafts use one saved supplier");
    return matches[0];
  };

  await create({ ...first, postingDate: invoiceDate }, 409);
  await create({ ...first, supplierId: randomUUID() }, 400);
  await create({ ...first, termsDays: -1 }, 400);
  await create({ ...first, termsDays: 60, due: "2026-11-14" }, 400);
  await create({ ...first, lines: [lines[0], { ...lines[1], account: "2000" }] }, 400);
  await create({ ...first, lines: [lines[0], { ...lines[1], department: "MISSING" }] }, 400);
  assert.equal((await read("suppliers")).some(row => row.name === supplier), false, "Failed drafts do not create a supplier");

  if (saveInBrowser) await saveInBrowser({ supplier, first, secondReference, asOf });
  else {
    await create(first, 201, reviewer);
    const savedSupplier = await findSupplier();
    await create({ ...first, id: randomUUID(), reference: secondReference, counterparty: undefined,
      supplierId: savedSupplier.id, termsDays: undefined, due: "2026-11-25", lines: [lines[2]] });
  }
  const savedSupplier = await findSupplier();
  const drafts = await aging(asOf);
  const saved = drafts.find(row => row.reference === reference);
  const second = drafts.find(row => row.reference === secondReference);
  assert(saved && second, "Both bills are saved");
  assert.deepEqual([saved.supplier_id, second.supplier_id], [savedSupplier.id, savedSupplier.id]);
  assert.deepEqual([second.due_on, second.terms_days], ["2026-11-25", null]);
  assert.equal(saved.posted, false);
  assert(!(await aging("2026-11-01")).some(row => row.id === saved.id));
  const payable = async date => BigInt((await read("trial-balance?date=" + date)).find(row => row.code === "2000").cents);
  const priorGL = await payable("2026-11-01"), beforePost = await payable(postingDate);

  const retry = { ...first, id: saved.id, counterparty: undefined, supplierId: savedSupplier.id };
  const author = saveInBrowser ? preparer : reviewer;
  await create(retry, 201, author);
  await create({ ...retry, invoiceDate: "2026-09-14", termsDays: 61 }, 409, author);
  await create({ ...retry, id: randomUUID() }, 409, author);
  const journal = await read("journal?id=" + saved.id);
  assert.equal(journal.book_date, postingDate);
  assert.deepEqual(journal.lines, [
    { account: "2000", cents: "-3510", department: null },
    { account: "6100", cents: "2001", department: "OPS" },
    { account: "6100", cents: "1009", department: "FIN" },
    { account: "5000", cents: "500", department: null },
  ]);
  const data = { id: saved.id };
  await request("post", { actor: author, data, status: 403 });
  const poster = saveInBrowser ? reviewer : controller;
  await request("post", { actor: poster, data });
  assert.equal(await payable("2026-11-01"), priorGL);
  assert.equal(await payable(postingDate), beforePost - 3510n, "AP changes on the GL posting date");
  const posted = (await aging(asOf)).find(row => row.id === saved.id);
  assert.deepEqual(
    [posted.posted, posted.invoice_on, posted.posting_on, posted.due_on, posted.terms_days,
      posted.age_days, posted.days_to_due, posted.outstanding_cents],
    [true, invoiceDate, postingDate, "2026-11-14", 60, 62, -2, "3510"],
  );
  assert(!(await aging("2026-11-01")).some(row => row.id === saved.id), "Posted bill is excluded before its GL date");
  assert.deepEqual(posted.credit_departments, { "6100": ["FIN", "OPS"], "5000": [null] });
  const credit = { id: randomUUID(), item: saved.id, kind: "credit", date: asOf, account: "6100", amount: "5" };
  const settle = (data, status = 201) => request("settlement", { actor: reviewer, data, status });
  await settle(credit, 400);
  await settle({ ...credit, department: "ENG" }, 400);
  await settle({ ...credit, department: null }, 400);
  const expense = async department => {
    const report = await read(`financial-statements?from=${postingDate}&through=${asOf}&department=${department}`);
    return BigInt(report.profitLoss.find(row => row.code === credit.account).cents);
  };
  const financeBefore = await expense("FIN"), operationsBefore = await expense("OPS");
  const { id: creditId } = creditInBrowser
    ? await creditInBrowser({ reference, asOf, account: credit.account, amount: credit.amount })
    : await settle({ ...credit, department: "FIN" });
  await settle({ ...credit, id: creditId, department: "FIN" });
  await settle({ ...credit, id: creditId, department: "OPS" }, 409);
  assert.equal((await read("journal?id=" + creditId)).lines[1].department, "FIN");
  await request("post", { actor: reviewer, data: { id: creditId }, status: 403 });
  await request("post", { actor: controller, data: { id: creditId } });
  assert.equal(await expense("FIN"), financeBefore - 500n, "Credit reduces the selected department's expense");
  assert.equal(await expense("OPS"), operationsBefore, "Other department's expense stays intact");
  assert.equal((await aging(asOf)).find(row => row.id === saved.id).outstanding_cents, "3010");

  const unassignedCredit = { ...credit, id: randomUUID(), account: "5000" };
  await settle(unassignedCredit);
  assert.equal((await read("journal?id=" + unassignedCredit.id)).lines[1].department, null);
  return { reference, asOf };
}

export async function checkInvoiceDraftCorrection(request, { preparer, reviewer }, { save, edit, post, check = () => {} } = {}) {
  const date = "2029-02-05", due = "2029-02-20";
  const journal = { id: randomUUID(), date, memo: "Fictional customer invoice",
    lines: [{ account: "1100", amount: "30.00" }, { account: "4000", amount: "-30.00" }] };
  const reference = "Fictional draft " + randomUUID().slice(0, 8);
  const invoice = { kind: "receivable", id: randomUUID(), date, due, reference, counterparty: "Fictional Draft Customer",
    account: "4000", department: "FIN", amount: "30.00",
    tax: { jurisdiction: "Fictional state", reference, taxable: "30.00", charged: "2.50" } };
  if (save) {
    invoice.id = await save(journal, invoice);
  } else {
    const rejection = await request("draft", { actor: preparer, data: journal, status: 400 });
    assert.equal(rejection.code, "receivables-control-account");
    assert.match(rejection.message, /control account.*Receivables/);
    await request("open-item", { actor: preparer, data: invoice, status: 201 });
  }
  const id = invoice.id;
  const readJournal = () => request("journal?id=" + id, { actor: reviewer });
  const listDraft = async actor => (await request("invoice-drafts", { actor })).find(row => row.id === id);
  const original = await readJournal();
  const ownDraft = await listDraft(preparer);
  assert.equal(ownDraft.edit.revision, original.revision);
  assert.equal(ownDraft.edit.subtotalCents, "3000");
  assert.equal(ownDraft.edit.tax.chargedCents, "250");
  const otherDraft = await listDraft(reviewer);
  assert.equal(otherDraft.edit, null);
  assert.match(otherDraft.restriction, /created this draft/);

  const correction = { ...invoice, reference: reference + " corrected", due: "2029-02-25", amount: "42.00",
    tax: { ...invoice.tax, taxable: "42.00", charged: "3.25" }, revision: original.revision };
  const update = (actor, data = correction, status = 200) => request("invoice-draft-update", { actor, data, status });
  await update(reviewer, correction, 403);
  await update(preparer, { ...correction, account: "1000" }, 400);
  await update(preparer, { ...correction, date: "2026-07-01" }, 409);
  assert.deepEqual(await readJournal(), original);
  if (edit) await edit(invoice, correction);
  else await update(preparer);
  const updated = await readJournal();
  assert.equal(updated.created_by, original.created_by);
  assert.equal(updated.posted_at, null);
  assert.equal(updated.memo, `Invoice ${correction.reference} · ${invoice.counterparty}`);
  assert.deepEqual(updated.lines.map(({ account, cents, department }) => [account, cents, department]),
    [["1100", "4525", null], ["4000", "-4200", "FIN"], ["2300", "-325", null]]);
  const savedDraft = await listDraft(preparer);
  assert.equal(savedDraft.due, correction.due);
  assert.equal(savedDraft.edit.tax.chargedCents, "325");
  assert.notEqual(savedDraft.edit.revision, original.revision);
  await update(preparer, correction, 409);
  assert.deepEqual(await readJournal(), updated);
  check("invoice-draft-edits-tax-and-rejects-stale-saves", true);

  await request("post", { actor: preparer, data: { id, revision: updated.revision }, status: 403 });
  const missingRevision = await request("post", { actor: reviewer, data: { id }, status: 409 });
  assert.match(missingRevision.message, /review the current draft/);
  assert.deepEqual(await readJournal(), updated);
  const staleRevision = await request("post", { actor: reviewer, data: { id, revision: original.revision }, status: 409 });
  assert.match(staleRevision.message, /draft changed/);
  assert.deepEqual(await readJournal(), updated);
  check("invoice-posting-rejects-invalid-revisions", true);
  if (post) await post(id, correction);
  else await request("post", { actor: reviewer, data: { id, revision: updated.revision } });
  const posted = await readJournal();
  assert.ok(posted.posted_at);
  assert.equal(posted.tax_bearing, true);
  assert.equal(await listDraft(preparer), undefined);
  await update(preparer, { ...correction, revision: posted.revision }, 409);
  assert.deepEqual(await readJournal(), posted);
  const aging = await request("open-items?date=" + correction.due, { actor: reviewer });
  const postedInvoice = aging.find(row => row.id === id);
  assert.equal(postedInvoice.outstanding_cents, "4525");
  assert.equal(postedInvoice.tax_bearing, true);
  const tieOut = await request("receivables-tie-out?date=" + correction.due, { actor: reviewer });
  assert.deepEqual(tieOut.items.find(row => row.id === id), postedInvoice);
  assertAgingMatchesReceivables(tieOut);
  check("corrected-invoice-visible-in-receivables-tie-out", true);
  check("corrected-invoice-separately-posted-and-immutable", true);
  return id;
}

export async function checkJournalCsvImport(request, { preparer, reviewer }, { origin, download, upload, check = () => {} }) {
  let csv;
  if (download) {
    csv = await download();
  } else {
    const response = await fetch(new URL("/journal-batch-example.csv", origin), { signal: AbortSignal.timeout(15000) });
    assert.equal(response.status, 200, "GET /journal-batch-example.csv");
    csv = await response.text();
  }
  const [header, debit, credit, ...extra] = csv.trimEnd().split(/\r?\n/);
  assert.equal(header, "reference,date,memo,account,amount");
  assert.equal(debit, "EXAMPLE-1,2027-01-15,Fictional payroll example,5000,125.00");
  assert.equal(credit, "EXAMPLE-1,2027-01-15,Fictional payroll example,1000,-125.00");
  assert.equal(extra.length, 0);
  check("journal-csv-download-has-balanced-native-example", true);

  const source = "Fictional journal CSV example " + randomUUID();
  const read = action => request(action, { actor: reviewer });
  const submit = upload ?? ((source, csv, status) => request("batch-import", {
    actor: preparer, data: { id: randomUUID(), source, csv }, status,
  }));
  const batches = () => read("journal-batches");
  const balance = () => read("trial-balance?date=2027-01-15");
  const accounts = await read("accounts");
  assert(accounts.some(account => account.code === "5000"));
  assert(accounts.some(account => account.code === "1000"));
  const before = await batches();
  const beforeJournals = await read("journals");
  const beforeBalance = await balance();
  const invalid = await submit(source, csv.replace("-125.00", "-124.00"), 400);
  assert.equal(invalid.message, "Debits and credits must balance.");
  assert.deepEqual(await batches(), before, "The rejected file must not create a batch");
  assert.deepEqual(await read("journals"), beforeJournals, "The rejected file must not create a journal");
  assert.deepEqual(await balance(), beforeBalance, "The rejected file must not post to the ledger");
  check("journal-csv-unbalanced-upload-rejected-no-writes", true);

  const { id } = await submit(source, csv, 201);
  const draft = (await batches()).find(batch => batch.id === id);
  const { uid, role } = await request("workspace", { actor: preparer });
  assert.equal(role, "preparer");
  assert.equal(draft.created_by, uid);
  assert.equal(draft.journals, 1);
  assert.equal(draft.posted_at, null);
  const [journal] = await read("batch-detail?id=" + id);
  assert.equal(journal.memo, "Fictional payroll example");
  assert.deepEqual(journal.lines.map(line => [line.account, line.cents]), [["5000", "12500"], ["1000", "-12500"]]);
  const readJournal = () => read("journal?id=" + journal.id);
  const post = (actor, status = 200) => request("batch-post", { actor, data: { id }, status });
  assert.equal((await post(preparer, 403)).message, "A reviewer must post the batch.");
  assert.equal((await readJournal()).posted_at, null);
  assert.deepEqual(await balance(), beforeBalance, "The draft must not post to the ledger");
  check("journal-csv-preparer-saves-draft-but-cannot-post", true);
  await post(reviewer);
  assert.ok((await batches()).find(batch => batch.id === id)?.posted_at);
  assert.ok((await readJournal()).posted_at);
  check("journal-csv-separate-reviewer-posts-the-batch", true);
}

export async function checkLinkedDraftRejection(request, { controller, preparer, reviewer }, rejectBatchInBrowser) {
  const date = "2026-06-30";
  const close = { actor: controller, data: { date } };
  const expectBlockedClose = async () => assert.match(
    (await request("lock", { ...close, status: 409 })).message, /outstanding journals/);
  const reject = id => request("reject", { actor: reviewer, data: { id } });
  const balance = () => request(`trial-balance?date=${date}`, { actor: reviewer });
  const expectRejectedJournal = async id => {
    const entry = await request(`journal?id=${id}`, { actor: reviewer });
    assert.ok(entry.rejected_at);
    assert.equal(entry.posted_at, null);
    assert.match((await request("post", { actor: reviewer, data: { id }, status: 409 })).message, /has been rejected/);
  };
  const before = await balance();
  const bill = { id: randomUUID(), kind: "payable", counterparty: "Fictional Paper Co.", reference: "DRAFT-56",
    date, due: date, account: "6100", amount: "12.00" };
  await request("open-item", { actor: preparer, data: bill, status: 201 });
  await expectBlockedClose();
  await request("reject", { actor: preparer, data: { id: bill.id }, status: 403 });
  assert.deepEqual(await reject(bill.id), { id: bill.id });
  assert.deepEqual(await reject(bill.id), { id: bill.id });
  await expectRejectedJournal(bill.id);
  const correctedBill = { ...bill, id: randomUUID(), amount: "11.00" };
  await request("open-item", { actor: preparer, data: correctedBill, status: 201 });
  await reject(correctedBill.id);

  const batch = {
    id: randomUUID(), source: "fictional payroll draft",
    csv: [
      "reference,date,memo,account,amount",
      `wages,${date},Draft wages,5000,25.00`,
      `wages,${date},Draft wages,1000,-25.00`,
      `fees,${date},Draft fees,6100,2.00`,
      `fees,${date},Draft fees,1000,-2.00`,
    ].join("\n"),
  };
  const batchDetail = id => request(`batch-detail?id=${id}`, { actor: reviewer });
  const draftBatch = await request("batch-import", { actor: preparer, data: batch, status: 201 });
  const journals = await batchDetail(draftBatch.id);
  assert.equal(journals.length, 2);
  await expectBlockedClose();
  const single = await request("reject", { actor: reviewer, data: { id: journals[0].id }, status: 409 });
  assert.match(single.message, /as part of its import batch/);
  const rejectBatch = { actor: reviewer, data: { id: batch.id } };
  await request("batch-reject", { ...rejectBatch, actor: preparer, status: 403 });
  if (rejectBatchInBrowser) await rejectBatchInBrowser(batch);
  assert.deepEqual(await request("batch-reject", rejectBatch), { id: batch.id });
  assert.deepEqual(await request("batch-reject", rejectBatch), { id: batch.id });
  const rejectedBatch = (await request("journal-batches", { actor: reviewer })).find(item => item.id === batch.id);
  assert.ok(rejectedBatch?.rejected_at);
  assert.equal(rejectedBatch.posted_at, null);
  assert.deepEqual(await batchDetail(batch.id), journals);
  for (const { id } of journals) await expectRejectedJournal(id);
  assert.match((await request("batch-post", { ...rejectBatch, status: 409 })).message, /has been rejected/);
  await request("batch-import", { actor: preparer, data: batch, status: 409 });
  const replacement = { ...batch, id: randomUUID() };
  assert.deepEqual(await request("batch-import", { actor: preparer, data: replacement, status: 201 }), { id: replacement.id });
  const originalIds = new Set(journals.map(journal => journal.id));
  const replacements = await batchDetail(replacement.id);
  assert.equal(replacements.length, 2);
  assert.ok(replacements.every(journal => !originalIds.has(journal.id)));
  await request("batch-reject", { actor: reviewer, data: { id: replacement.id } });
  assert.deepEqual(await request("lock", close), { lockedThrough: date });
  assert.deepEqual(await balance(), before);
  return { bill: bill.id, batch: batch.id };
}

async function certify() {
  const configured = new URL(process.env.NEANDER_CERTIFICATION_ORIGIN ?? "");
  const origin = configured.origin;
  const local = configured.protocol === "http:" && ["localhost", "127.0.0.1"].includes(configured.hostname);
  assert.ok(configured.protocol === "https:" || local, "Use a staging or loopback origin");
  const publisher = local ? process.env.LEDGERWELL_TEST_EMAIL ?? "publisher@ledgerwell.example"
    : process.env.NEANDER_CERTIFICATION_INBOX;
  assert.ok(publisher, "Use the inbox of the account publishing this disposable Ledgerwell instance");
  const suffix = randomUUID();
  const accounts = ["controller", "preparer", "reviewer"].map(role => ({
    role,
    email: `${role}-${suffix}@ledgerwell.example`,
    cookie: undefined,
  }));
  const [controller, preparer, reviewer] = accounts;
  controller.email = publisher;

  async function request(action, { actor, data, status = 200 } = {}) {
    const response = await fetch(new URL(`/api/ledger/${action}`, origin), {
      method: data ? "POST" : "GET",
      headers: { ...(data ? { origin, "content-type": "application/json" } : {}), ...(actor?.cookie ? { cookie: actor.cookie } : {}) },
      ...(data ? { body: JSON.stringify(data) } : {}),
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    assert.equal(response.status, status, `${data ? "POST" : "GET"} /api/ledger/${action}`);
    const body = await response.json();
    const session = response.headers.getSetCookie().find(value => /^ledgerwell_session=[^;]/.test(value))?.split(";")[0];
    if (["redeem-sign-in-link", "setup"].includes(action) && response.ok) {
      assert.ok(actor && session, "Expected a session after verified redemption");
      actor.cookie = session;
    } else {
      assert.equal(session, undefined, "This request must not issue a session");
    }
    return body;
  }

  async function mailRequest(path, { token, body, method = body ? "POST" : "GET", status = 200 } = {}) {
    const send = () => fetch(new URL(path, "https://api.mail.tm"), {
      method, redirect: "error", signal: AbortSignal.timeout(10000),
      headers: { ...(token && { authorization: `Bearer ${token}` }), ...(body && { "content-type": "application/json" }) },
      ...(body && { body: JSON.stringify(body) }),
    });
    let response = await send();
    for (let attempt = 0; method === "GET" && (response.status === 429 || response.status >= 500) && attempt < 3; attempt++) {
      await response.body?.cancel();
      await pause(3000 * (attempt + 1));
      response = await send();
    }
    assert.equal(response.status, status, `Disposable certification inbox ${method} ${path.split("/")[1]}`);
    return status === 204 ? undefined : response.json();
  }

  async function emailLink(actor, entry) {
    if (local) {
      const emulator = process.env.FIREBASE_AUTH_EMULATOR_HOST;
      const project = process.env.NEANDER_AUTH_PROJECT_ID;
      const tenant = process.env.NEANDER_AUTH_TENANT_ID;
      assert.ok(emulator && /^127\.0\.0\.1:\d+$/.test(emulator) && project && tenant);
      const response = await fetch(
        `http://${emulator}/emulator/v1/projects/${encodeURIComponent(project)}/tenants/${encodeURIComponent(tenant)}/oobCodes`,
        { signal: AbortSignal.timeout(5000) },
      );
      assert.equal(response.status, 200);
      const messages = (await response.json()).oobCodes;
      return messages.findLast(message => message.email === actor.email && message.requestType === "EMAIL_SIGNIN")?.oobCode;
    }
    const token = actor.mailToken;
    assert.ok(token, "Require the recipient's dedicated mailbox token");
    const seen = new Set();
    const deadline = Date.now() + 180_000;
    while (Date.now() < deadline) {
      for (const row of (await mailRequest("/messages", { token }))["hydra:member"]) {
        if (seen.has(row.id)) continue;
        seen.add(row.id);
        const message = await mailRequest("/messages/" + encodeURIComponent(row.id), { token });
        if (!message.to.some(item => item.address === actor.email)) continue;
        for (const candidate of (message.text ?? "").match(/https:\/\/[^\s<>]+/g) ?? []) {
          const url = URL.parse(candidate);
          if (!url) continue;
          const link = URL.parse(url.searchParams.get("link") ?? candidate);
          const next = link && URL.parse(link.searchParams.get("continueUrl") ?? "");
          const code = link?.searchParams.get("oobCode");
          if (next?.origin === origin && next.searchParams.get("entry") === entry && code) {
            return code;
          }
        }
      }
      await pause(3000);
    }
  }

  assert.equal((await fetch(origin + "/api/ready", { signal: AbortSignal.timeout(15000) })).status, 200, "GET /api/ready");
  await request("journals", { status: 401 });
  await request("setup", { data: { email: preparer.email, name: "Other company", code: "invalid" }, status: 403 });
  await request("send-setup-link", { data: { email: controller.email } });
  controller.mailToken = process.env.NEANDER_CERTIFICATION_MAIL_TOKEN;
  const code = await emailLink(controller, "setup");
  assert.ok(code, "The first publisher received the normal verification link");
  await request("setup", { actor: controller, data: { email: controller.email, code, name: "Northline Systems" }, status: 201 });
  await request("setup", { data: { email: controller.email, code, name: "Another workspace" }, status: 409 });
  if (!local) {
    preparer.email = process.env.NEANDER_CERTIFICATION_EDITOR_INBOX;
    preparer.mailToken = process.env.NEANDER_CERTIFICATION_EDITOR_MAIL_TOKEN;
    reviewer.email = process.env.NEANDER_CERTIFICATION_REVIEWER_INBOX;
    reviewer.mailToken = process.env.NEANDER_CERTIFICATION_REVIEWER_MAIL_TOKEN;
    assert.ok(preparer.email && preparer.mailToken && reviewer.email && reviewer.mailToken,
      "Require separate run-scoped preparer and reviewer inboxes");
    assert.equal(new Set([controller.email, preparer.email, reviewer.email]).size, 3);
  }
  for (const actor of [preparer, reviewer]) {
    const data = { email: actor.email, role: actor.role };
    assert.deepEqual(await request("member", { actor: controller, data, status: 201 }), { invited: true, linkSent: true });
    const pending = (await request("team", { actor: controller })).find(row => row.email === actor.email);
    assert.ok(pending?.pending && !pending.active);
    await request("workspace", { actor, status: 401 });
    await request("sign-in", { data: { email: actor.email, password: randomUUID() }, status: 401 });
    const code = await emailLink(actor, "sign-in");
    assert.ok(code, "The invited member received a sign-in link");
    await request("redeem-sign-in-link", { actor, data: { email: actor.email, code } });
    assert.equal((await request("workspace", { actor })).role, actor.role);
  }

  await checkLinkedDraftRejection(request, { controller, preparer, reviewer });
  const date = "2026-09-15";
  const journal = {
    id: randomUUID(), date, memo: `Opening cash ${suffix}`,
    lines: [{ account: "1000", amount: "2175.53" }, { account: "3000", amount: "-2175.53" }],
  };
  await request("draft", { actor: preparer, data: { ...journal, lines: [{ account: "1000", amount: "1" }, { account: "3000", amount: "-2" }] }, status: 400 });
  await request("draft", { actor: preparer, data: journal, status: 201 });
  await request("draft", { actor: preparer, data: journal, status: 201 });

  const attachmentId = randomUUID();
  const attachmentPath = `/api/evidence/${journal.id}/${attachmentId}`;
  const content = "Fictional opening balance support for Ledgerwell staging.";
  const upload = await fetch(origin + attachmentPath, {
    method: "POST", headers: { origin, cookie: preparer.cookie, "x-filename": "opening-support.txt", "content-type": "application/octet-stream" },
    body: content, signal: AbortSignal.timeout(15000),
  });
  assert.equal(upload.status, 201, `POST ${attachmentPath}`);
  const anonymous = await fetch(origin + attachmentPath, { signal: AbortSignal.timeout(15000) });
  assert.equal(anonymous.status, 401, `GET ${attachmentPath} without identity`);
  const file = await fetch(origin + attachmentPath, { headers: { cookie: reviewer.cookie }, signal: AbortSignal.timeout(15000) });
  assert.equal(file.status, 200, `GET ${attachmentPath}`);
  assert.equal(await file.text(), content);

  await request("post", { actor: preparer, data: { id: journal.id }, status: 403 });
  await request("post", { actor: reviewer, data: { id: journal.id } });
  await request("post", { actor: reviewer, data: { id: journal.id } });
  const postedFile = await fetch(origin + attachmentPath, { headers: { cookie: reviewer.cookie }, signal: AbortSignal.timeout(15000) });
  assert.equal(postedFile.status, 200, `GET ${attachmentPath} after posting`);
  assert.equal(await postedFile.text(), content);
  const entries = await request("journals", { actor: reviewer });
  assert.equal(entries.filter(entry => entry.id === journal.id && entry.posted_at).length, 1);
  const balances = await request(`trial-balance?date=${date}`, { actor: reviewer });
  assert.equal(balances.find(account => account.code === "1000").cents, "217553");
  assert.equal(balances.find(account => account.code === "3000").cents, "-217553");

  const rejectedDraft = { ...journal, id: randomUUID(), memo: "Duplicate opening balance" };
  await request("draft", { actor: preparer, data: rejectedDraft, status: 201 });
  const periodClose = { actor: controller, data: { date: "2026-09-30" } };
  assert.match((await request("lock", { ...periodClose, status: 409 })).message, /outstanding journals/);
  const rejection = { id: rejectedDraft.id };
  await request("reject", { actor: reviewer, data: rejection });
  assert.match((await request("post", { actor: reviewer, data: rejection, status: 409 })).message, /has been rejected/);
  const rejected = (await request("journals", { actor: reviewer })).find(entry => entry.id === rejectedDraft.id);
  assert.ok(rejected?.rejected_at);
  assert.equal(rejected.posted_at, null);
  assert.deepEqual(await request("lock", periodClose), { lockedThrough: periodClose.data.date });
  await request("draft", { actor: preparer, data: { ...journal, id: randomUUID() }, status: 409 });
  const reversal = { id: randomUUID(), source: journal.id, date: "2026-10-01" };
  await request("reverse", { actor: preparer, data: reversal, status: 201 });
  await request("reject", { actor: reviewer, data: { id: reversal.id } });
  assert.match((await request("post", { actor: reviewer, data: { id: reversal.id }, status: 409 })).message, /has been rejected/);
  const correctedReversal = { ...reversal, id: randomUUID() };
  await request("reverse", { actor: preparer, data: correctedReversal, status: 201 });
  await request("post", { actor: reviewer, data: { id: correctedReversal.id } });
  const subsequent = await request("trial-balance?date=2026-10-01", { actor: reviewer });
  assert.equal(subsequent.find(account => account.code === "1000").cents, "0");
  assert.equal((await request(`trial-balance?date=${date}`, { actor: reviewer })).find(account => account.code === "1000").cents, "217553");

  const browserPath = "/clone-browser.mjs";
  const runBrowser = process.env.NEANDER_CERTIFICATION_BROWSER_PROFILE
    ? (await import(browserPath)).checkHostedPayout : undefined;
  const actors = { controller, preparer, reviewer };
  await checkStatementVoid(request, actors);
  let receipts;
  const runReceipts = async callbacks => receipts = await checkUnappliedReceipts(request, actors, callbacks);

  let ach;
  let opening;
  let singleReceipt;
  const runAch = async browser => ach = await checkHostedAch(request, actors, browser);
  const runOpening = async saveInBrowser => opening = await checkOpeningBalances(request, actors, saveInBrowser);
  const runSingleReceipt = async browser => singleReceipt = await checkSingleReceiptPayout(request, actors, browser);
  let bills;
  const runBills = async browser => bills = await checkStructuredBills(request, actors, browser);
  const runJournalCsv = (browser = {}) => checkJournalCsvImport(request, actors, { origin, ...browser });
  const runInvoiceDraft = browser => checkInvoiceDraftCorrection(request, actors, browser);
  const runStoreLocations = browser => checkStoreLocations(request, actors, browser);
  const exclusions = await statementExclusionFixture(request, actors);
  const payout = await checkPayoutAndReceivables(request, actors, runBrowser && (async fixture => {
    Object.assign(fixture, { runReceipts });
    const statements = await manualStatementFixtures(request, actors);
    const bankRules = await bankRuleFixtures(request, actors);
    const suggestions = await suggestedMatchFixture(request, actors);
    await runBrowser({
      origin, cookie: preparer.cookie, reviewerCookie: reviewer.cookie, controllerCookie: controller.cookie,
      fixture, statements, exclusions, bankRules, suggestions, runSingleReceipt, runAch, runBills, runJournalCsv, runInvoiceDraft, runStoreLocations, runOpening,
    });
  }));

  receipts ??= await runReceipts();
  const close = await checkSavedReconciliation(request, actors);
  singleReceipt ??= await runSingleReceipt();
  ach ??= await runAch();
  bills ??= await runBills();
  opening ??= await runOpening();
  if (!runBrowser) {
    await exclusions.confirmByApi();
    await runJournalCsv();
    await runInvoiceDraft();
    await runStoreLocations();
  }

  await request("sign-out", { actor: reviewer, data: {} });
  await request("workspace", { actor: reviewer, status: 401 });

  const receiptEvidence = `As of ${receipts.early} USD 120 open/50 unapplied and ${receipts.late} USD 90 open/20 unapplied tied to ledger. Invoice ${receipts.invoice.id}, receipt ${receipts.receipt.id}, reviewed allocation ${receipts.allocation.id}, unmatched adjustment ${receipts.adjustment.id}.`;
  const encodeEvidence = ({ database, ...other }) => JSON.stringify({
    ...other,
    database: { ...database, reference: database.reference + " " + receiptEvidence },
  });
  await writeFile(process.argv[2], encodeEvidence({
    auth: { status: "passed", reference: "Verified publisher setup, pending invitations, recipient redemption and session revocation" },
    storage: { status: "passed", reference: "Private download and anonymous rejection for attachment " + attachmentId },
    database: { status: "passed", reference: [
      "Independent draft rejection blocked posting and cleared period close.",
      "An independent reviewer rejected a linked bill and a two-journal CSV batch. The originals stayed in history, posting was denied, their references could be reused, and close succeeded with unchanged ledger balances.",
      "A controller could not void their own import. An independent reviewer voided it, retained its match history, and released the cutoff and reference for a corrected import. The reconciled replacement could not be voided.",
      "A changed bank balance at the statement cutoff blocked period close until explicit reapproval of the current report. A posting after the statement cutoff and within the closing period did not block close. Reapproval preserved the original report.",
      `Payout ${payout.statement} tied 100 + 150 - 5 to 245 and reused the components retained in the voided original's history.`,
      `Single-receipt payout ${singleReceipt} tied 2500 - 75 to 2425 with invoice and fee links and no duplicate postings after rematch.`,
      `Invoice ${payout.invoice} tied 300 - 200 - 25 to 75. Close ${close.first} retained the outstanding 20.`,
      "A fully matched statement with an unexplained difference stayed open without a saved report, then closed after the opening balance posted.",
      `ACH ${ach.id} recorded one 250 cash entry with two invoice links.`,
      `Bill ${bills.reference} verified supplier reuse, balanced lines, invoice aging and a department-specific credit.`,
      "The journal CSV example imported as a Preparer draft, an unbalanced upload made no ledger changes, and a separate Reviewer posted the valid batch.",
      "A fictional invoice draft was corrected by its preparer, posted by a separate reviewer, and protected from further edits.",
      "Two fictional card-sales journals retained their store locations through independent posting and appeared separately in location-filtered profit and loss. Untagged sales remained valid.",
      "Excluding the duplicate bank debit tied the statement to 8465 and left one import with the excluded source row and reason in its receipt.",
      `Opening balance ${opening.id} required a controller draft and separate reviewer posting, then appeared on the correct report date.`,
    ].join(" ") },
  }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await certify();
}
