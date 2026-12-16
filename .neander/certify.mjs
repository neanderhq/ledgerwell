import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { setTimeout as pause } from "node:timers/promises";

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
  password: randomUUID() + "aD9#",
  cookie: undefined,
}));
const [controller, preparer, reviewer] = accounts;
controller.email = publisher;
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
  if (["sign-in", "setup"].includes(action) && actor && response.ok) {
    actor.cookie = response.headers.getSetCookie().find(value => value.startsWith("ledgerwell_session="))?.split(";")[0];
    assert.ok(actor.cookie, "Expected an authenticated session");
  }
  return body;
}

async function controllerLink() {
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
    return messages.findLast(message => message.email === publisher && message.requestType === "EMAIL_SIGNIN")?.oobCode;
  }
  const token = process.env.NEANDER_CERTIFICATION_MAIL_TOKEN;
  assert.ok(token, "Require the verified staging publisher's dedicated mailbox token");
  const seen = new Set();
  const deadline = Date.now() + 180_000;
  async function mailbox(path) {
    const response = await fetch(new URL(path, "https://api.mail.tm"), {
      headers: { authorization: `Bearer ${token}` }, redirect: "error", signal: AbortSignal.timeout(10000),
    });
    assert.equal(response.status, 200, "Read the dedicated staging mailbox");
    return response.json();
  }
  while (Date.now() < deadline) {
    for (const row of (await mailbox("/messages"))["hydra:member"]) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      const message = await mailbox("/messages/" + encodeURIComponent(row.id));
      if (!message.to.some(item => item.address === publisher)) continue;
      for (const candidate of (message.text ?? "").match(/https:\/\/[^\s<>]+/g) ?? []) {
        const url = URL.parse(candidate);
        if (!url) continue;
        const link = URL.parse(url.searchParams.get("link") ?? candidate);
        const next = link && URL.parse(link.searchParams.get("continueUrl") ?? "");
        if (next?.origin === origin && next.searchParams.get("entry") === "setup" && link.searchParams.has("oobCode")) {
          return link.searchParams.get("oobCode");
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
const code = await controllerLink();
assert.ok(code, "The first publisher received the normal verification link");
await request("setup", { actor: controller, data: { email: controller.email, code, name: "Northline Systems" }, status: 201 });
await request("setup", { data: { email: controller.email, code, name: "Another workspace" }, status: 409 });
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

const rejectedDraft = { ...journal, id: randomUUID(), memo: "Duplicate opening balance" };
await request("draft", { actor: preparer, data: rejectedDraft, status: 201 });
const close = { actor: controller, data: { date: "2026-09-30" } };
assert.match((await request("lock", { ...close, status: 409 })).message, /outstanding journals/);
await request("reject", { actor: reviewer, data: { id: rejectedDraft.id } });
assert.match((await request("post", { actor: reviewer, data: { id: rejectedDraft.id }, status: 409 })).message, /has been rejected/);
const rejected = (await request("journals", { actor: reviewer })).find(entry => entry.id === rejectedDraft.id);
assert.ok(rejected?.rejected_at);
assert.equal(rejected.posted_at, null);
assert.deepEqual(await request("lock", close), { lockedThrough: close.data.date });
await request("draft", { actor: preparer, data: { ...journal, id: randomUUID() }, status: 409 });
const reversal = { id: randomUUID(), source: journal.id, date: "2026-10-01" };
await request("reverse", { actor: preparer, data: reversal, status: 201 });
assert.match((await request("reject", { actor: reviewer, data: { id: reversal.id }, status: 409 })).message, /standalone drafts/);
await request("post", { actor: reviewer, data: { id: reversal.id } });
const subsequent = await request("trial-balance?date=2026-10-01", { actor: reviewer });
assert.equal(subsequent.find(account => account.code === "1000").cents, "0");
assert.equal((await request(`trial-balance?date=${date}`, { actor: reviewer })).find(account => account.code === "1000").cents, "217553");

await writeFile(process.argv[2], JSON.stringify({
  auth: { status: "passed", reference: "Separate managed controller, preparer and reviewer sign-ins and access checks" },
  storage: { status: "passed", reference: "Private download and anonymous rejection for attachment " + attachmentId },
  database: { status: "passed", reference: "Journal posting, trial balance and reversal persisted. Independent draft rejection blocked posting and cleared period close." },
}));
