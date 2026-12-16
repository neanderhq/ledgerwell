import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import ts from "typescript";

const origin = "https://ledger.example.test";
const email = "member@example.test";
const body = { email, password: "test-password-only", code: "test-code", name: "Example Workspace" };
const calls = [];
const clients = new Map();
let total = 0;
let initialized = false;
let admissionAvailable = true;

export class Pool {
  on() {}

  async query(sql, [client, totalLimit, clientLimit, trustIngressPeer] = []) {
    if (sql.includes("update public_auth_budget")) {
      if (!admissionAvailable) throw new Error("Fixture database unavailable");
      const count = clients.get(client) ?? 0;
      if (total >= totalLimit || (trustIngressPeer && count >= clientLimit)) return { rowCount: 0 };
      total++;
      if (trustIngressPeer) clients.set(client, count + 1);
      return { rowCount: 1 };
    }
    calls.push("workspace query");
    if (sql.startsWith("select exists")) return { rows: [{ initialized }] };
    if (sql.startsWith("select 1 from workspaces")) return { rowCount: Number(initialized) };
    if (sql.startsWith("insert into workspaces")) initialized = true;
    return { rowCount: 1 };
  }

  async connect() {
    calls.push("workspace connection");
    return { query: this.query.bind(this), release() {} };
  }
}

export class GoogleAuth {
  async getIdTokenClient() {
    calls.push("publisher credential");
    return { idTokenProvider: { fetchIdToken: async () => "fixture-token" } };
  }
}

export const applicationDefault = () => ({});
export const getApps = () => [];
export const initializeApp = () => ({});
const tenant = {
  async verifyIdToken() {
    calls.push("verify token");
    return { uid: "test-member", email, email_verified: true };
  },
};
export const getAuth = () => ({ tenantManager: () => ({ authForTenant: () => tenant }) });
export const cookies = async () => ({
  set: () => calls.push("set session"),
  delete: () => calls.push("clear session"),
});
export class Storage {}

test("public auth shares a budget and throttles before invoking downstream handlers", async (t) => {
  // Load the actual route and handlers while replacing service entry points.
  const stubs = new Set(["pg", "firebase-admin/app", "firebase-admin/auth", "google-auth-library", "next/headers", "@google-cloud/storage"]);
  const root = new URL("../", import.meta.url);
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (stubs.has(specifier)) return { url: import.meta.url, shortCircuit: true };
      if (specifier.startsWith("@/")) return nextResolve(new URL(specifier.slice(2) + ".ts", root).href, context);
      if (context.parentURL?.endsWith(".ts") && specifier.startsWith(".")) {
        return nextResolve(specifier + ".ts", context);
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url.startsWith(root.href) && url.endsWith(".ts")) {
        const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
          compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
        });
        return { format: "module", source: outputText, shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
  t.after(() => hooks.deregister());
  Object.assign(process.env, {
    DATABASE_URL: "stub-database",
    LEDGERWELL_ORIGIN: origin,
    NEANDER_AUTH_API_KEY: "fixture-key",
    NEANDER_AUTH_PROJECT_ID: "fixture-project",
    NEANDER_AUTH_TENANT_ID: "fixture-tenant",
    NEANDER_AUTH_FIRST_PUBLISHER_URL: "https://publisher.example.test/cloud/auth/first-publisher",
  });
  delete process.env.FIREBASE_AUTH_EMULATOR_HOST;
  delete process.env.LEDGERWELL_TRUST_INGRESS_PEER;
  t.mock.method(globalThis, "fetch", async (url) => {
    const target = new URL(url);
    if (target.hostname === "publisher.example.test") {
      calls.push("publisher lookup");
      await setImmediate();
      return Response.json({ email });
    }
    assert.equal(target.hostname, "identitytoolkit.googleapis.com");
    calls.push(target.pathname);
    return Response.json({ localId: "test-member", idToken: "fixture-session" });
  });

  const { GET, POST } = await import("../app/api/ledger/[action]/route.ts");
  const firstClient = "192.0.2.1";
  function route(action, peer = firstClient, overrides = {}) {
    const headers = { origin, "content-type": "application/json", "x-forwarded-for": `192.0.2.99, ${peer}`, ...overrides };
    const options = action === "setup-status" ? { headers } : { method: "POST", headers, body: JSON.stringify(body) };
    const handler = action === "setup-status" ? GET : POST;
    return handler(new Request(`${origin}/api/ledger/${action}`, options), { params: Promise.resolve({ action }) });
  }

  assert.deepEqual(await (await route("setup-status")).json(), { setupRequired: true });
  assert.equal(total, 1);
  assert.equal(clients.size, 0);
  total = 120;
  const beforeDefaultDenial = calls.length;
  assert.equal((await route("sign-in", "192.0.2.5")).status, 429);
  assert.equal(calls.length, beforeDefaultDenial);

  total = 0;
  process.env.LEDGERWELL_TRUST_INGRESS_PEER = "true";
  assert.deepEqual(await (await route("setup-status")).json(), { setupRequired: true });
  const links = await Promise.all([route("send-setup-link"), route("send-setup-link")]);
  for (const link of links) assert.deepEqual(await link.json(), { accepted: true });
  assert.equal(calls.filter(call => call === "publisher lookup").length, 1);
  const setup = await route("setup");
  assert.equal(setup.status, 201);
  assert.deepEqual(await setup.json(), { created: true });
  assert.equal(initialized, true);
  assert.equal(calls.filter(call => call === "publisher lookup").length, 2);
  for (const [action, result] of [
    ["sign-in", { signedIn: true }],
    ["send-sign-in-link", { accepted: true }],
    ["redeem-sign-in-link", { signedIn: true }],
    ["sign-out", { signedIn: false }],
  ]) {
    const response = await route(action);
    assert.equal(response.status, 200, action);
    assert.deepEqual(await response.json(), result, action);
  }
  assert.equal(calls.filter(call => call === "set session").length, 3);

  assert.equal(clients.get(firstClient), 7);
  for (let i = 7; i < 30; i++) assert.equal((await route("setup-status")).status, 200);
  const before = calls.length;
  for (const action of ["setup-status", "sign-in", "send-setup-link", "send-sign-in-link", "redeem-sign-in-link", "setup"]) {
    const denied = await route(action);
    assert.equal(denied.status, 429, action);
    assert.equal(calls.length, before, action);
  }

  for (const peer of ["192.0.2.2", "192.0.2.3", "192.0.2.4"]) {
    for (let i = 0; i < 30; i++) assert.equal((await route("setup-status", peer)).status, 200);
  }
  const beforeGlobal = calls.length;
  assert.equal((await route("sign-in", "192.0.2.5")).status, 429);
  assert.equal(calls.length, beforeGlobal);

  for (const available of [true, false]) {
    admissionAvailable = available;
    assert.equal((await route("setup-status")).status, available ? 429 : 503);
    const beforeSignOut = calls.length;
    assert.equal((await route("sign-out", firstClient, { origin: "https://other.example.test" })).status, 403);
    assert.equal((await route("sign-out", firstClient, { "content-type": "text/plain" })).status, 415);
    assert.equal(calls.length, beforeSignOut);
    const signedOut = await route("sign-out");
    assert.equal(signedOut.status, 200);
    assert.deepEqual(await signedOut.json(), { signedIn: false });
    assert.deepEqual(calls.slice(beforeSignOut), ["clear session"]);
  }
  assert.equal(calls.length, beforeGlobal + 2);
});
