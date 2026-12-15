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
  const session = response.headers.getSetCookie().find(value => value.match(/^ledgerwell_session=[^;]/))?.split(";")[0];
  if (["redeem-sign-in-link", "setup"].includes(action) && response.ok) {
    assert.ok(actor && session, "Expected a session after verified redemption");
    actor.cookie = session;
  } else {
    assert.equal(session, undefined, "This request must not issue a session");
  }
  return body;
}

async function mailRequest(path, { token, body, method = body ? "POST" : "GET", status = 200 } = {}) {
  const response = await fetch(new URL(path, "https://api.mail.tm"), {
    method, redirect: "error", signal: AbortSignal.timeout(10000),
    headers: { ...(token && { authorization: `Bearer ${token}` }), ...(body && { "content-type": "application/json" }) },
    ...(body && { body: JSON.stringify(body) }),
  });
  assert.equal(response.status, status, "Disposable certification inbox request");
  return status === 204 ? undefined : response.json();
}

async function createInbox(actor) {
  const domains = await mailRequest("/domains");
  const domain = domains["hydra:member"].find(item => item.isActive && !item.isPrivate)?.domain;
  assert.ok(domain, "A disposable mail domain is available");
  actor.email = `ledgerwell-${actor.role}-${suffix}@${domain}`;
  const body = { address: actor.email, password: randomUUID() + "aD9#" };
  const account = await mailRequest("/accounts", { body, status: 201 });
  actor.inboxId = account.id;
  ({ token: actor.mailToken } = await mailRequest("/token", { body }));
}

async function emailLink(actor, entry, previous) {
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
    return messages.findLast(message => message.email === actor.email && message.requestType === "EMAIL_SIGNIN" && message.oobCode !== previous)?.oobCode;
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
        if (next?.origin === origin && next.searchParams.get("entry") === entry && code && code !== previous) {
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
for (const actor of [preparer, reviewer]) {
  try {
    if (!local) await createInbox(actor);
    const data = { email: actor.email, role: actor.role };
    assert.deepEqual(await request("member", { actor: controller, data, status: 201 }), { invited: true, linkSent: true });
    const pending = (await request("team", { actor: controller })).find(row => row.email === actor.email);
    assert.ok(pending?.pending && !pending.active);
    await request("sign-in", { data: { email: actor.email, password: randomUUID() }, status: 401 });
    const code = await emailLink(actor, "sign-in");
    assert.ok(code, "The invited member received a sign-in link");
    await request("redeem-sign-in-link", { actor, data: { email: actor.email, code } });
    assert.equal((await request("workspace", { actor })).role, actor.role);
    if (actor === reviewer) {
      await request("send-sign-in-link", { data: { email: actor.email } });
      // Read the fresh link while the disposable inbox still exists.
      actor.nextCode = await emailLink(actor, "sign-in", code);
      assert.ok(actor.nextCode, "The reviewer received a fresh sign-in link");
    }
  } finally {
    if (actor.mailToken && actor.inboxId) {
      await mailRequest("/accounts/" + encodeURIComponent(actor.inboxId), { token: actor.mailToken, method: "DELETE", status: 204 });
    }
  }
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
await request("redeem-sign-in-link", { actor: reviewer, data: { email: reviewer.email, code: reviewer.nextCode } });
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
  auth: { status: "passed", reference: "Verified controller setup, pending invitations and separate recipient sessions" },
  storage: { status: "passed", reference: "Private download and anonymous rejection for attachment " + attachmentId },
  database: { status: "passed", reference: "Posted journal " + journal.id + " persisted across sign-ins and tied to trial balance and reversal" },
}));
