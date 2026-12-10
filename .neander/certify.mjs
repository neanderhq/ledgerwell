import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";

const configured = new URL(process.env.NEANDER_CERTIFICATION_ORIGIN ?? "");
const origin = configured.origin;
const local = configured.protocol === "http:" && ["localhost", "127.0.0.1"].includes(configured.hostname);
assert.ok(configured.protocol === "https:" || local, "Use a staging or loopback origin");
const key = process.env.NEANDER_CERTIFICATION_COMPANY_SETUP_KEY;
assert.ok(key, "A setup input is required for certification");
const suffix = randomUUID();
const accounts = ["controller", "preparer", "reviewer"].map(role => ({
  role,
  email: `${role}-${suffix}@ledgerwell.example`,
  password: randomUUID() + "aD9#",
  cookie: undefined,
}));
const [controller, preparer, reviewer] = accounts;
const credentials = ({ email, password }) => ({ email, password });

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
  if (action === "sign-in" && response.ok) {
    actor.cookie = response.headers.getSetCookie().find(value => value.startsWith("ledgerwell_session="))?.split(";")[0];
    assert.ok(actor.cookie, "Expected an authenticated session");
  }
  return body;
}

assert.equal((await fetch(origin + "/api/ready", { signal: AbortSignal.timeout(15000) })).status, 200, "GET /api/ready");
await request("journals", { status: 401 });
await request("setup", { data: { ...credentials(controller), key, name: "Northline Systems" }, status: 201 });
await request("sign-in", { actor: controller, data: credentials(controller) });
for (const actor of [preparer, reviewer]) {
  await request("member", { actor: controller, data: { ...credentials(actor), role: actor.role }, status: 201 });
  await request("sign-in", { actor, data: credentials(actor) });
  assert.equal((await request("workspace", { actor })).role, actor.role);
}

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
await request("sign-out", { actor: reviewer, data: {} });
reviewer.cookie = undefined;
await request("sign-in", { actor: reviewer, data: credentials(reviewer) });
const entries = await request("journals", { actor: reviewer });
assert.equal(entries.filter(entry => entry.id === journal.id && entry.posted_at).length, 1);
const balances = await request(`trial-balance?date=${date}`, { actor: reviewer });
assert.equal(balances.find(account => account.code === "1000").cents, "217553");
assert.equal(balances.find(account => account.code === "3000").cents, "-217553");

await request("lock", { actor: controller, data: { date: "2026-09-30" } });
await request("draft", { actor: preparer, data: { ...journal, id: randomUUID() }, status: 409 });
const reversal = { id: randomUUID(), source: journal.id, date: "2026-10-01" };
await request("reverse", { actor: preparer, data: reversal, status: 201 });
await request("post", { actor: reviewer, data: { id: reversal.id } });
const subsequent = await request("trial-balance?date=2026-10-01", { actor: reviewer });
assert.equal(subsequent.find(account => account.code === "1000").cents, "0");
assert.equal((await request(`trial-balance?date=${date}`, { actor: reviewer })).find(account => account.code === "1000").cents, "217553");

await writeFile(process.argv[2], JSON.stringify({
  auth: { status: "passed", reference: "Separate managed controller, preparer and reviewer sign-ins and access checks" },
  storage: { status: "passed", reference: "Private download and anonymous rejection for attachment " + attachmentId },
  database: { status: "passed", reference: "Posted journal " + journal.id + " persisted across sign-ins and tied to trial balance and reversal" },
}));
