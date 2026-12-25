import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deleteApp, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { freePort, waitReady } from "./test-server.mjs";

const emulator = process.env.FIREBASE_AUTH_EMULATOR_HOST;
const project = process.env.NEANDER_AUTH_PROJECT_ID;
assert.ok(/^127\.0\.0\.1:\d+$/.test(emulator ?? "") && project?.startsWith("demo-"));
const email = "publisher@ledgerwell.example";
const identity = initializeApp({ projectId: project });
const tenants = getAuth(identity).tenantManager();
const { tenantId } = await tenants.createTenant({
  displayName: "ledgerwell-test",
  emailSignInConfig: { enabled: true, passwordRequired: false },
});
const tenant = tenants.authForTenant(tenantId);

const port = await freePort();
const origin = `http://127.0.0.1:${port}`;
const publishedRuntime = "https://runtime.example.test";
const fixture = await mkdtemp(join(tmpdir(), "ledgerwell-publisher-"));
const preview = join(fixture, "preview.cjs");
await writeFile(preview, "exports.requestPreviewOwner = async () => null;\n");

Object.assign(process.env, {
  LEDGERWELL_ORIGIN: origin,
  LEDGERWELL_TEST_ORIGIN: origin,
  LEDGERWELL_TEST_EMAIL: email,
  NEANDER_AUTH_TENANT_ID: tenantId,
  NEANDER_AUTH_API_KEY: randomUUID(),
});
delete process.env.NEANDER_AUTH_FIRST_PUBLISHER_URL;
delete process.env.NEANDER_AUTH_CREDENTIAL_MODE;

async function withApp(env, verify) {
  const app = spawn(process.execPath, [".next/standalone/server.js"], {
    env: { ...process.env, HOSTNAME: "127.0.0.1", PORT: String(port), ...env },
    stdio: "inherit",
  });
  const stopped = once(app, "close");
  try {
    await waitReady(origin, () => app.exitCode !== null || app.signalCode !== null);
    await verify();
  } finally {
    app.kill();
    await stopped;
  }
}

async function assertUnclaimedSetup(code, message) {
  const claim = await fetch(origin + "/api/ledger/setup", {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ email, code, name: "Northline Systems" }),
    signal: AbortSignal.timeout(10000),
  });
  assert.equal(claim.status, 403);
  assert.equal((await claim.json()).message, message);
  assert.deepEqual(claim.headers.getSetCookie(), [], "Denied setup must not issue a session");
  const status = await fetch(origin + "/api/ledger/setup-status", { signal: AbortSignal.timeout(5000) });
  assert.equal(status.status, 200);
  assert.deepEqual(await status.json(), { setupRequired: true }, "Denied setup leaves the workspace unclaimed");
}

async function checkUnverifiedPublisher() {
  const password = randomUUID() + "x7#";
  const user = await tenant.createUser({ email, password, emailVerified: false });
  try {
    const signIn = await fetch(`http://${emulator}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=ledgerwell-test`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tenantId, email, password, returnSecureToken: true }),
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(signIn.status, 200);
    const { idToken } = await signIn.json();
    const decoded = await tenant.verifyIdToken(idToken, true);
    assert.equal(decoded.uid, user.uid);
    assert.equal(decoded.email_verified, false);

    // The emulator always verifies an email-link redemption. Exercise the post-redemption
    // safeguard with a real unverified emulator identity and normal tenant verification.
    const identityFixture = createServer((incoming, reply) => {
      if (incoming.method === "POST" && incoming.url?.startsWith("/identitytoolkit.googleapis.com/v1/accounts:signInWithEmailLink?")) {
        incoming.resume();
        reply.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ idToken }));
        return;
      }
      const upstream = request(`http://${emulator}${incoming.url}`, { method: incoming.method, headers: incoming.headers }, response => {
        reply.writeHead(response.statusCode, response.headers);
        response.pipe(reply);
      });
      upstream.on("error", () => reply.destroy());
      incoming.pipe(upstream);
    });
    identityFixture.listen(0, "127.0.0.1");
    await once(identityFixture, "listening");
    try {
      await withApp({
        ...published,
        FIREBASE_AUTH_EMULATOR_HOST: `127.0.0.1:${identityFixture.address().port}`,
      }, () => assertUnclaimedSetup("unverified-fixture", "Verify your email before continuing."));
    } finally {
      await new Promise(resolve => identityFixture.close(resolve));
    }
  } finally {
    await tenant.deleteUser(user.uid);
  }
}

const published = {
  NEANDER_AUTH_FIRST_PUBLISHER_URL: publishedRuntime + "/cloud/auth/first-publisher",
  NEANDER_PUBLISHED_RUNTIME_URL: publishedRuntime,
  NEANDER_AUTH_CREDENTIAL_MODE: "app-pass",
};
try {
  await withApp({ NEANDER_PREVIEW_ACCOUNT_LINK_HELPER: preview }, () =>
    assertUnclaimedSetup("preview-fixture", "Only the project owner can set up Neander Accounting in Preview."));
  await checkUnverifiedPublisher();
  await withApp(published, () => import("./verify-daily-books.mjs"));
} finally {
  await rm(fixture, { recursive: true, force: true });
  await deleteApp(identity);
}
