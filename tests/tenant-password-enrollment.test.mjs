import assert from "node:assert/strict";
import { scryptSync } from "node:crypto";
import { test } from "node:test";
import { importTenantPasswordUser } from "../server/tenant-password-enrollment.ts";

const config = { projectId: "ledgerwell-test", tenantId: "ledgerwell-tenant" };
const credential = { uid: "ledgerwell-user", email: "member@example.test", password: "test-password-only" };
const accessToken = async () => "fixture-token";

test("imports a salted password hash into the app's tenant without overwriting accounts", async ({ mock }) => {
  const request = mock.method(globalThis, "fetch", async () => Response.json({}));
  await importTenantPasswordUser(config, credential, accessToken);

  assert.equal(request.mock.callCount(), 1);
  const [url, options] = request.mock.calls[0].arguments;
  assert.equal(url, "https://identitytoolkit.googleapis.com/v1/projects/ledgerwell-test/tenants/ledgerwell-tenant/accounts:batchCreate");
  assert.equal(options.method, "POST");
  assert.equal(options.headers.authorization, "Bearer fixture-token");
  assert.equal(options.redirect, "error");
  assert.equal(options.body.includes(credential.password), false);

  const { users, ...parameters } = JSON.parse(options.body);
  assert.deepEqual(parameters, {
    hashAlgorithm: "STANDARD_SCRYPT", cpuMemCost: 131072, blockSize: 8,
    parallelization: 1, dkLen: 32, sanityCheck: true, allowOverwrite: false,
  });
  assert.equal(users.length, 1);
  const { localId, email, passwordHash, salt } = users[0];
  assert.equal(localId, credential.uid);
  assert.equal(email, credential.email);
  assert.equal(Buffer.from(salt, "base64").length, 16);
  const expected = scryptSync(credential.password, Buffer.from(salt, "base64"), 32,
    { N: 131072, r: 8, p: 1, maxmem: 256 * 1024 * 1024 });
  assert.equal(passwordHash, expected.toString("base64"));
});

test("rejects a per-user import failure even when the provider returns HTTP 200", async ({ mock }) => {
  mock.method(globalThis, "fetch", async () =>
    Response.json({ error: [{ index: 0, message: "fixture provider response" }] }));
  await assert.rejects(importTenantPasswordUser(config, credential, accessToken), {
    message: "Managed password enrollment is unavailable.",
  });
});
