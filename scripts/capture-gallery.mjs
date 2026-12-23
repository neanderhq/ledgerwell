import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { chromium, expect } from "@playwright/test";
import { galleryPaths, galleryResponse, journals, reportPeriod, statements, workspace } from "./fixtures/gallery.mjs";
import { waitForJournals } from "./ledger-browser-journey.mjs";
import { freePort, waitReady } from "./test-server.mjs";

const viewport = { width: 1440, height: 900 };
const port = await freePort();
const origin = `http://127.0.0.1:${port}`;
const app = spawn(process.execPath, [".next/standalone/server.js"], {
  env: { HOSTNAME: "127.0.0.1", PORT: String(port), NODE_ENV: "production", TZ: "UTC", NEXT_TELEMETRY_DISABLED: "1" },
  stdio: "inherit",
});
const stopped = once(app, "close");
let browser;

try {
  await waitReady(origin, () => app.exitCode !== null || app.signalCode !== null);
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    baseURL: origin, viewport, deviceScaleFactor: 1, locale: "en-GB", timezoneId: "UTC",
    colorScheme: "light", reducedMotion: "reduce", serviceWorkers: "block",
  });
  const failures = [];
  await context.route("**/*", route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === origin && !url.pathname.startsWith("/api/")) return route.continue();
    const response = url.origin === origin ? galleryResponse(request.method(), url) : undefined;
    if (response !== undefined) return route.fulfill({ json: response });
    failures.push(`Unexpected request: ${request.method()} ${url.pathname}`);
    return route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  page.on("pageerror", error => failures.push(error.message));
  page.on("response", response => {
    if (!response.ok()) failures.push(`HTTP ${response.status()}: ${new URL(response.url()).pathname}`);
  });
  await page.clock.setFixedTime(new Date(reportPeriod.through + "T12:00:00Z"));
  await page.addInitScript(() => {
    let seed = 42;
    Math.random = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
  });

  async function capture() {
    const main = page.getByRole("main");
    await expect(main).toBeVisible();
    await expect(main.getByRole("alert")).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Sign in", exact: true })).toHaveCount(0);
    await expect(page.getByText("Opening Neander Accounting…", { exact: true })).toHaveCount(0);
    assert.doesNotMatch(await main.innerText(), /[\w.+-]+@[\w.-]+\.[a-z]{2,}/i, "Gallery contains an email address");
    assert(await page.evaluate(async () => {
      const fonts = await Promise.all([400, 500, 600].map(weight => document.fonts.load(`${weight} 14px Inter`)));
      await document.fonts.ready;
      return fonts.every(faces => faces.length > 0);
    }), "The bundled Inter fonts loaded");
    await page.evaluate(() => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    });
    await page.mouse.move(0, 0);
    assert.deepEqual(failures, []);
    const png = await page.screenshot({ animations: "disabled", caret: "hide", scale: "css" });
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [viewport.width, viewport.height]);
    return png;
  }

  await page.goto("/");
  await waitForJournals(page);
  await expect(page.getByText(workspace, { exact: true }).first()).toBeVisible();
  const tableRows = page.getByRole("main").getByRole("row").filter({ has: page.getByRole("cell") });
  await expect(tableRows).toHaveText(journals.map(journal => new RegExp(`${journal.memo}.*Posted`)));
  const cover = await capture();

  await page.getByRole("button", { name: "Bank statements", exact: true }).click();
  await expect(tableRows).toHaveText(statements.map(statement =>
    new RegExp(`${statement.starts_on} to ${statement.ends_on}.*Reconciled`)));
  const bank = await capture();

  await page.getByRole("button", { name: "Financial statements", exact: true }).click();
  await page.getByLabel("Period start").fill(reportPeriod.from);
  await page.getByLabel("Period end").fill(reportPeriod.through);
  await page.getByRole("button", { name: "Run statements", exact: true }).click();
  const profitLoss = page.getByRole("region", { name: "Profit and loss" });
  const balanceSheet = page.getByRole("region", { name: "Balance sheet" });
  await expect(profitLoss.getByRole("cell", { name: "4000 · Service revenue" })).toBeVisible();
  await expect(profitLoss.getByRole("row", { name: /Net income/ })).toContainText("$3,425.00");
  await expect(balanceSheet.getByRole("cell", { name: "1000 · Operating cash" })).toBeVisible();
  await expect(balanceSheet.getByRole("row", { name: /Total assets/ })).toContainText("$3,425.00");
  const financial = await capture();

  const images = [cover, bank, financial];
  assert.deepEqual(failures, []);
  assert.equal(images.length, galleryPaths.length);
  await mkdir(dirname(galleryPaths[0]), { recursive: true });
  for (const [index, png] of images.entries()) {
    assert(!images.slice(0, index).some(other => png.equals(other)), "Each frame must have distinct content");
  }
  await Promise.all(galleryPaths.map((path, index) => writeFile(path, images[index])));
  console.log(`Captured ${galleryPaths.join(", ")} at ${viewport.width}×${viewport.height}.`);
} finally {
  try {
    await browser?.close();
  } finally {
    app.kill();
    await stopped;
  }
}
