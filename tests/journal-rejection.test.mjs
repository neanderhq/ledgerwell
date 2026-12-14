import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

const connectionString = process.env.LEDGERWELL_TEST_DATABASE_URL;

test("independent rejection prevents posting and clears the period close blocker", {
  skip: !connectionString && "Requires the isolated CI database",
}, async (t) => {
  const auth = `data:text/javascript,${encodeURIComponent(`
    let actor;
    export function setActor(member) { actor = member; }
    export async function signedIn() { return actor; }
    export const addMember = null, requestEmailLink = null, setMemberAccess = null,
      setup = null, signIn = null, signInWithLink = null, signOut = null;
  `)}`;
  // Supply the signed-in member locally and resolve the application's TypeScript imports in Node.
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "@/server/auth") return nextResolve(auth, context);
      if (specifier.startsWith("@/")) {
        return nextResolve(new URL(`../${specifier.slice(2)}.ts`, import.meta.url).href, context);
      }
      if (context.parentURL?.endsWith(".ts") && /^\.{1,2}\//.test(specifier)) {
        return nextResolve(`${specifier}.ts`, context);
      }
      return nextResolve(specifier, context);
    },
  });
  t.after(() => hooks.deregister());

  const { POST } = await import("../app/api/ledger/[action]/route.ts");
  const { db, transaction } = await import("../server/db.ts");
  const { seedAccounts } = await import("../server/ledger.ts");
  const { setActor } = await import(auth);
  process.env.DATABASE_URL = connectionString;
  const pool = db();
  t.after(() => pool.end());
  await migrate(drizzle(pool), { migrationsFolder: "drizzle" });

  const workspace = randomUUID();
  const actors = Object.fromEntries(["controller", "preparer", "reviewer"].map(role => [role, {
    uid: randomUUID(), workspace_id: workspace, role,
  }]));
  await transaction(async client => {
    await client.query("insert into workspaces (id,name) values ($1,'Test workspace')", [workspace]);
    for (const { uid, role } of Object.values(actors)) {
      await client.query("insert into members (workspace_id,uid,email,role) values ($1,$2,$3,$4)",
        [workspace, uid, `${role}@example.test`, role]);
    }
    await seedAccounts(client, workspace);
  });

  const origin = "http://localhost";
  async function request(action, role, data, status = 200) {
    setActor(actors[role]);
    const response = await POST(new Request(`${origin}/api/ledger/${action}`, {
      method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(data),
    }), { params: Promise.resolve({ action }) });
    const body = await response.json();
    assert.equal(response.status, status, `${action} as ${role}: ${JSON.stringify(body)}`);
    return body;
  }

  const id = randomUUID();
  const date = "2026-09-30";
  await request("draft", "preparer", {
    id, date, memo: "Opening balance draft",
    lines: [{ account: "1000", amount: "10.00" }, { account: "3000", amount: "-10.00" }],
  }, 201);
  await request("lock", "controller", { date }, 409);
  await request("reject", "preparer", { id }, 403);
  await request("reject", "reviewer", { id });
  await request("post", "reviewer", { id }, 409);
  assert.deepEqual(await request("lock", "controller", { date }), { lockedThrough: date });
  const { rows } = await pool.query("select actor from audit_events where workspace_id=$1 and action='journal.rejected' and target=$2",
    [workspace, id]);
  assert.deepEqual(rows, [{ actor: actors.reviewer.uid }]);
});
