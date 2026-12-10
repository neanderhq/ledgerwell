import assert from "node:assert/strict";
import { chromium } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";

const origin = process.env.LEDGERWELL_TEST_ORIGIN;
const email = process.env.LEDGERWELL_TEST_EMAIL;
const password = process.env.LEDGERWELL_TEST_PASSWORD;
const evidence = process.env.LEDGERWELL_TEST_EVIDENCE;
assert.ok(origin && email && password && evidence);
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
    await page.getByLabel("Password").fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.getByText("All Journals", { exact: true }).first().waitFor();
    await audit("journals");
    await page.screenshot({ path: resolve(evidence, `journals-${width}.png`) });
    if (width > 768) {
      await page.getByRole("button", { name: "New journal", exact: true }).click();
      await page.getByLabel("Memo").fill("Opening balance walkthrough");
      await page.getByRole("combobox", { name: "Account 1" }).click();
      await page.getByRole("option", { name: /Operating cash/ }).click();
      await page.getByRole("combobox", { name: "Account 2" }).click();
      await page.getByRole("option", { name: /Contributed capital/ }).click();
      await page.getByLabel("Amount 1").fill("25.00");
      await page.getByLabel("Amount 2").fill("-24.00");
      await page.getByRole("button", { name: "Save draft" }).click();
      await page.getByRole("alert").getByText("Debits and credits must balance.").waitFor();
      await page.getByLabel("Amount 2").fill("-25.00");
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
