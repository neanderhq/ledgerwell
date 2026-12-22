import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { galleryPaths, galleryResponse, journals, reportPeriod, statements } from "../scripts/fixtures/gallery.mjs";

test("the gallery command targets the Ledgerwell manifest in editorial order", async () => {
  const manifest = await readFile(new URL("../.neander/template.yaml", import.meta.url), "utf8");
  const { scripts } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.match(manifest, /^id: ledgerwell$/m);
  assert.equal(scripts.gallery, "pnpm run build && node scripts/capture-gallery.mjs");
  const [, cover, screens] = /^thumbnail: ([^\n]+)\nscreenshots:\n((?:  - [^\n]+\n)+)/m.exec(manifest);
  assert.deepEqual([cover, ...screens.trimEnd().split("\n").map(line => line.slice(4))], galleryPaths);
});

test("gallery responses are read-only and contain a balanced fictional ledger", () => {
  const report = new URL("http://127.0.0.1/api/ledger/financial-statements?" + new URLSearchParams(reportPeriod));
  const response = galleryResponse("GET", report);
  assert.equal(response.netIncome, "342500");
  assert.equal(response.totalAssets, "342500");
  assert.equal(response.totalLiabilitiesAndEquity, response.totalAssets);
  assert.equal(statements[0].opening_cents, statements[1].closing_cents);
  assert.equal(statements[0].closing_cents, response.balanceSheet.find(row => row.code === "1000").cents);
  for (const journal of journals) {
    assert.equal(journal.lines.reduce((sum, line) => sum + Number(line.cents), 0), 0);
  }
  assert.equal(galleryResponse("POST", report), undefined);
  assert.equal(galleryResponse("GET", new URL("?from=2020-01-01&through=2020-01-31", report)), undefined);
  assert.equal(galleryResponse("GET", new URL("/api/ledger/send-sign-in-link", report)), undefined);
});
