import assert from "node:assert/strict";
import { chromium } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { waitForJournals } from "./ledger-browser-journey.mjs";

const origin = process.env.LEDGERWELL_TEST_ORIGIN;
const email = process.env.LEDGERWELL_TEST_EMAIL;
const emulator = process.env.FIREBASE_AUTH_EMULATOR_HOST;
const project = process.env.NEANDER_AUTH_PROJECT_ID;
const tenant = process.env.NEANDER_AUTH_TENANT_ID;
const evidence = process.env.LEDGERWELL_TEST_EVIDENCE;
assert.ok(origin && /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin) && email && evidence
  && /^127\.0\.0\.1:\d+$/.test(emulator ?? "") && project && tenant, "Use an isolated local workspace and identity emulator");
await mkdir(evidence, { recursive: true });
const browser = await chromium.launch();
const defects = [];
try {
  for (const width of [375, 768, 1440]) {
    const context = await browser.newContext({ viewport: { width, height: 900 } });
    const page = await context.newPage();
    page.on("pageerror", error => defects.push(`${width}px: ${error.message}`));
    await page.goto(origin);
    await page.getByRole("heading", { name: "Sign in" }).waitFor();
    const audit = async label => {
      const { violations } = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
      for (const item of violations) defects.push(`${width}px ${label}: ${item.id} ${item.nodes.map(node => node.target.join(" ")).join("; ")}`);
      if (!(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))) defects.push(`${width}px ${label}: horizontal page overflow`);
    };
    await audit("sign-in");
    await page.getByLabel("Email").fill(email);
    await page.getByRole("button", { name: "Send sign-in link" }).click();
    await page.getByText(/check your email/).waitFor();
    const mailbox = await fetch(
      `http://${emulator}/emulator/v1/projects/${encodeURIComponent(project)}/tenants/${encodeURIComponent(tenant)}/oobCodes`,
      { signal: AbortSignal.timeout(5000) },
    );
    assert.equal(mailbox.status, 200);
    const { oobCodes } = await mailbox.json();
    const code = oobCodes.findLast(message => message.email === email && message.requestType === "EMAIL_SIGNIN")?.oobCode;
    assert.ok(code, "Expected a sign-in link for the browser fixture");
    await page.goto(origin + "/?" + new URLSearchParams({ entry: "sign-in", oobCode: code }));
    await page.getByLabel("Email").fill(email);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await waitForJournals(page);
    await audit("journals");
    await page.screenshot({ path: resolve(evidence, `journals-${width}.png`) });
    if (width > 768) {
      await page.getByRole("button", { name: "New journal", exact: true }).click();
      await page.getByLabel("Memo").fill("Opening balance walkthrough");
      await page.getByRole("combobox", { name: "Account 1" }).click();
      await page.getByRole("option", { name: /Operating cash/ }).click();
      await page.getByRole("combobox", { name: "Account 2" }).click();
      await page.getByRole("option", { name: /Contributed capital/ }).click();
      await page.getByLabel("Debit 1").fill("25.00");
      await page.getByLabel("Credit 2").fill("24.00");
      await page.getByRole("button", { name: "Save draft" }).click();
      await page.getByRole("alert").filter({ hasText: "Debits and credits must balance." }).waitFor();
      await page.getByLabel("Credit 2").fill("25.00");
      await page.getByRole("button", { name: "Save draft" }).click();
      await page.getByText("Draft saved. Ask a reviewer to post it.").waitFor();
      await audit("new journal");
      await page.getByRole("button", { name: "Journals", exact: true }).click();
      await page.getByText("Opening balance walkthrough", { exact: true }).first().waitFor();
      await page.screenshot({ path: resolve(evidence, "journal-with-draft.png") });
    }
    await context.close();
  }
} finally {
  await browser.close();
}
for (const defect of defects) console.error(defect);
assert.equal(defects.length, 0, "No accessibility, page overflow or browser errors");
