import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { extname } from "node:path";
import { test } from "node:test";

const origin = "http://127.0.0.1:8000";
const tenant = "fixture-tenant";
const invitation = { email: "reviewer@example.test", role: "reviewer", active: false, pending: true, department: null };
const controller = { uid: "controller", email: "controller@example.test", role: "controller", workspace_id: "fixture-workspace" };
const controllerSession = "00000000-0000-4000-8000-000000000000~controller-token";
const invitationToken = "invitee-token";
let verifiedIdentity;
let requestSession;
let tokenChecks = 0;
let cookieWrites = 0;
let transactionStarts = 0;

export const getApps = () => [{ name: "ledgerwell" }];
export const applicationDefault = undefined, initializeApp = undefined;
export const getAuth = () => ({
  tenantManager: () => ({
    authForTenant(id) {
      assert.equal(id, tenant);
      return {
        async verifyIdToken(token, checkRevoked) {
          assert.equal(checkRevoked, true);
          if (token === "controller-token") return controller;
          assert.equal(token, invitationToken);
          tokenChecks++;
          return verifiedIdentity;
        },
      };
    },
  }),
});

export async function cookies() {
  return {
    get: name => name === "ledgerwell_session" && requestSession ? { value: requestSession } : undefined,
    set: () => { cookieWrites++; },
  };
}

export class Pool {
  async query(sql) {
    if (sql.startsWith("select 1 from email_link_sessions")) return { rowCount: 1 };
    if (sql.includes("from members m join workspaces")) return { rows: [controller] };
    if (sql.includes("from member_invitations i")) return { rows: [invitation] };
    assert.fail("Unexpected database query");
  }

  async connect() {
    transactionStarts++;
    assert.fail("Denied redemption must not start an activation transaction");
  }
}

export const Storage = undefined;
export class GoogleAuth {}

test("Ledgerwell requires the provider identity to have the invited email verified", async t => {
  const environment = {
    LEDGERWELL_ORIGIN: origin,
    NEANDER_AUTH_PROJECT_ID: "fixture-project",
    NEANDER_AUTH_TENANT_ID: tenant,
    NEANDER_AUTH_API_KEY: "fixture-key",
    FIREBASE_AUTH_EMULATOR_HOST: "127.0.0.1:9099",
    DATABASE_URL: "fixture",
  };
  const previous = Object.fromEntries(Object.keys(environment).map(name => [name, process.env[name]]));
  Object.assign(process.env, environment);
  t.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  const dependencies = new Set(["firebase-admin/app", "firebase-admin/auth", "next/headers",
    "pg", "@google-cloud/storage", "google-auth-library"]);
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (dependencies.has(specifier)) return nextResolve(import.meta.url, context);
      if (specifier.startsWith("@/")) {
        return nextResolve(new URL(`../${specifier.slice(2)}.ts`, import.meta.url).href, context);
      }
      return nextResolve(specifier.startsWith(".") && !extname(specifier) ? `${specifier}.ts` : specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  const route = await import("../app/api/ledger/[action]/route.ts");
  const provider = t.mock.method(globalThis, "fetch", async (url, options) => {
    const endpoint = new URL(url);
    assert.equal(endpoint.origin, "http://127.0.0.1:9099");
    assert.equal(endpoint.pathname, "/identitytoolkit.googleapis.com/v1/accounts:signInWithEmailLink");
    assert.deepEqual(JSON.parse(options.body), { email: invitation.email, oobCode: "fixture-code", tenantId: tenant });
    return Response.json({ idToken: invitationToken });
  });

  const cases = [
    ["unverified email", { email: invitation.email, email_verified: false }],
    ["different verified email", { email: "other@example.test", email_verified: true }],
  ];
  for (const [name, identity] of cases) {
    await t.test(name, async () => {
      verifiedIdentity = { uid: "fixture-reviewer", ...identity };
      requestSession = undefined;
      const before = tokenChecks;
      const response = await route.POST(new Request(origin + "/api/ledger/redeem-sign-in-link", {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({ email: invitation.email, code: "fixture-code" }),
      }), { params: Promise.resolve({ action: "redeem-sign-in-link" }) });

      assert.equal(tokenChecks, before + 1);
      assert.equal(response.status, 403);
      assert.deepEqual(await response.json(), { message: "Verify your email before continuing." });
      assert.deepEqual(response.headers.getSetCookie(), []);
      assert.equal(cookieWrites, 0);
      assert.equal(transactionStarts, 0);

      requestSession = controllerSession;
      const team = await route.GET(new Request(origin + "/api/ledger/team"), { params: Promise.resolve({ action: "team" }) });
      assert.equal(team.status, 200);
      assert.deepEqual(await team.json(), [invitation]);
    });
  }
  assert.equal(provider.mock.callCount(), cases.length);
});
