import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import Module, { registerHooks } from "node:module";
import { before, test } from "node:test";

const origin = "https://runtime.example.test";
const path = "/cloud/auth/first-publisher";
const owner = "publisher@example.test";
let publisherEmail;

before(async () => {
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      assert.notEqual(specifier, "google-auth-library", "Publisher lookup must not load workload credentials");
      return nextResolve(specifier === "./http" ? "./http.ts" : specifier, context);
    },
  });
  try {
    ({ publisherEmail } = await import("../server/publisher.ts"));
  } finally {
    hooks.deregister();
  }
});

function publisherEnvironment(t, overrides = {}) {
  const values = {
    NEANDER_AUTH_FIRST_PUBLISHER_URL: origin + path,
    NEANDER_PUBLISHED_RUNTIME_URL: origin,
    NEANDER_AUTH_CREDENTIAL_MODE: "app-pass",
    NEANDER_PREVIEW_ACCOUNT_LINK_HELPER: undefined,
    FIREBASE_AUTH_EMULATOR_HOST: undefined,
    NEANDER_AUTH_PROJECT_ID: undefined,
    LEDGERWELL_ORIGIN: undefined,
    ...overrides,
  };
  const previous = process.env;
  process.env = { ...previous };
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  t.after(() => { process.env = previous; });
}

function mockRuntimeMount(t, load) {
  const original = Module.prototype.require;
  return t.mock.method(Module.prototype, "require", function (name) {
    if (this.filename === "/run/secrets/package.json") return load(name);
    return original.call(this, name);
  });
}

test("the web recipe provisions the shared credential mode for first-publisher lookup", () => {
  const recipe = readFileSync(new URL("../.neander/compose.yaml", import.meta.url), "utf8");
  for (const binding of ["NEANDER_AUTH_FIRST_PUBLISHER_URL", "NEANDER_AUTH_CREDENTIAL_MODE"]) {
    assert.match(recipe, new RegExp(
      `^    - service: web\\n      name: ${binding}\\n      required: false\\n      source: provisioned\\n      provider: IdentityPlatform$`, "m",
    ));
  }
});

test("published lookup uses the mounted adapter and preserves verification-required status", async t => {
  publisherEnvironment(t);
  const requestFirstPublisher = t.mock.fn(async () => Response.json({ email: owner }));
  mockRuntimeMount(t, name => {
    assert.equal(name, "./publisher.cjs");
    return { requestFirstPublisher };
  });
  const directFetch = t.mock.method(globalThis, "fetch", () => assert.fail("Expected the mounted adapter"));

  assert.equal(await publisherEmail(), owner);
  requestFirstPublisher.mock.mockImplementation(async () => new Response(null, { status: 409 }));
  await assert.rejects(publisherEmail, { status: 409 });
  requestFirstPublisher.mock.mockImplementation(async () => new Response("invalid JSON"));
  await assert.rejects(publisherEmail, { status: 503 });
  requestFirstPublisher.mock.mockImplementation(async () => Response.json({ email: "" }));
  await assert.rejects(publisherEmail, { status: 503 });
  assert.equal(requestFirstPublisher.mock.callCount(), 4);
  assert.equal(directFetch.mock.callCount(), 0);
});

test("published lookup rejects invalid configuration before loading credentials", async t => {
  publisherEnvironment(t);
  const load = t.mock.fn(() => assert.fail("Invalid configuration must not load an adapter"));
  mockRuntimeMount(t, load);
  const directFetch = t.mock.method(globalThis, "fetch", () => assert.fail("Invalid configuration must not fetch"));

  delete process.env.NEANDER_AUTH_CREDENTIAL_MODE;
  await assert.rejects(publisherEmail, { status: 503 });
  process.env.NEANDER_AUTH_CREDENTIAL_MODE = "google-id-token";
  await assert.rejects(publisherEmail, { status: 503 });
  process.env.NEANDER_AUTH_CREDENTIAL_MODE = "app-pass";
  for (const address of [
    "https://other.example.test" + path,
    "http://runtime.example.test" + path,
    origin + "/other-action",
    origin + path + "?unexpected=1",
  ]) {
    process.env.NEANDER_AUTH_FIRST_PUBLISHER_URL = address;
    await assert.rejects(publisherEmail, { status: 503 });
  }
  assert.equal(load.mock.callCount(), 0);
  assert.equal(directFetch.mock.callCount(), 0);
});

test("an unavailable mounted adapter fails without a direct fetch", async t => {
  publisherEnvironment(t);
  mockRuntimeMount(t, () => { throw new Error("fixture adapter missing"); });
  const directFetch = t.mock.method(globalThis, "fetch", () => assert.fail("Adapter failure must not fall back"));
  await assert.rejects(publisherEmail, { status: 503 });
  assert.equal(directFetch.mock.callCount(), 0);
});

test("Preview uses the mounted owner helper and denies an unconfirmed owner", async t => {
  const helper = "/run/neander/preview-helper.cjs";
  publisherEnvironment(t, {
    NEANDER_AUTH_FIRST_PUBLISHER_URL: undefined,
    NEANDER_PREVIEW_ACCOUNT_LINK_HELPER: helper,
  });
  const requestPreviewOwner = t.mock.fn(async () => owner);
  mockRuntimeMount(t, name => {
    assert.equal(name, helper);
    return { requestPreviewOwner };
  });
  assert.equal(await publisherEmail(), owner);
  requestPreviewOwner.mock.mockImplementation(async () => null);
  await assert.rejects(publisherEmail, { status: 403 });
});

test("the disposable accounting fixture can still use its loopback endpoint", async t => {
  const endpoint = "http://127.0.0.1:8123" + path;
  publisherEnvironment(t, {
    NEANDER_AUTH_FIRST_PUBLISHER_URL: endpoint,
    NEANDER_AUTH_CREDENTIAL_MODE: undefined,
    FIREBASE_AUTH_EMULATOR_HOST: "127.0.0.1:9099",
    NEANDER_AUTH_PROJECT_ID: "demo-ledgerwell",
    LEDGERWELL_ORIGIN: "http://127.0.0.1:8000",
  });
  const fetch = t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url.href, endpoint);
    assert.equal(options.method, "POST");
    assert.equal(options.redirect, "error");
    assert.equal(options.headers, undefined);
    return Response.json({ email: owner });
  });
  assert.equal(await publisherEmail(), owner);
  process.env.LEDGERWELL_ORIGIN = "https://ledgerwell.example.test";
  await assert.rejects(publisherEmail, { status: 503 });
  assert.equal(fetch.mock.callCount(), 1);
});
