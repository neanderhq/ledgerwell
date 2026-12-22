export async function waitForJournals(page) {
  await page.getByText("All Journals", { exact: true }).first().waitFor();
}
