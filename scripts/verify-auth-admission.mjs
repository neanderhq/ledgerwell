import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { freePort, waitReady } from "./test-server.mjs";

assert.ok(process.env.DATABASE_URL, "Set DATABASE_URL to the disposable CI PostgreSQL service.");
const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
const suffix = randomUUID().replaceAll("-", "");
const database = `admission_db_${suffix}`;
const role = `admission_role_${suffix}`;
const ownerUrl = new URL(process.env.DATABASE_URL);
ownerUrl.pathname = `/${database}`;
const runtimeUrl = new URL(ownerUrl);
runtimeUrl.username = role;
runtimeUrl.password = "";
const owner = new pg.Client({ connectionString: ownerUrl.href });
const oldMigrations = await mkdtemp(join(tmpdir(), "ledgerwell-migrations-"));
const children = [];
let ownerConnected = false;

async function startApp() {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [".next/standalone/server.js"], {
    env: {
      ...process.env, DATABASE_URL: runtimeUrl.href, PORT: String(port), HOSTNAME: "127.0.0.1",
      LEDGERWELL_ORIGIN: origin, LEDGERWELL_TRUST_INGRESS_PEER: "true",
    },
    stdio: ["ignore", "inherit", "inherit"],
  });
  // Track completion before waiting on HTTP readiness.
  children.push({ child, exited: once(child, "exit") });
  await waitReady(origin, () => child.exitCode !== null);
  return origin;
}

async function clock() {
  const { rows: [row] } = await owner.query(`
    select date_trunc('minute', now()) as minute,
      extract(milliseconds from now())::int as elapsed
  `);
  return row;
}

try {
  await admin.connect();
  await admin.query(`create database ${database}`);
  await admin.query(`create role ${role} login`);
  await owner.connect();
  ownerConnected = true;

  const journal = JSON.parse(await readFile("drizzle/meta/_journal.json", "utf8"));
  journal.entries = journal.entries.filter(entry => entry.idx <= 6);
  assert.equal(journal.entries.at(-1).tag, "0006_department_access");
  await mkdir(join(oldMigrations, "meta"));
  await writeFile(join(oldMigrations, "meta", "_journal.json"), JSON.stringify(journal));
  for (const { tag } of journal.entries) {
    await copyFile(`drizzle/${tag}.sql`, join(oldMigrations, `${tag}.sql`));
  }
  await migrate(drizzle(owner), { migrationsFolder: oldMigrations });
  assert.equal((await owner.query("select to_regclass('public_auth_budget') as budget")).rows[0].budget, null);
  await migrate(drizzle(owner), { migrationsFolder: "drizzle" });
  assert.deepEqual((await owner.query("select singleton, total, clients from public_auth_budget")).rows,
    [{ singleton: true, total: 0, clients: {} }]);

  await owner.query(`grant usage on schema public to ${role}`);
  await owner.query(`grant select on workspaces to ${role}`);
  await owner.query(`grant select, update on public_auth_budget to ${role}`);
  const origins = [await startApp(), await startApp()];
  let requestNumber = 0;
  async function status(peer) {
    const origin = origins[requestNumber++ % origins.length];
    const result = await fetch(origin + "/api/ledger/setup-status", {
      headers: { "x-forwarded-for": peer }, signal: AbortSignal.timeout(5000),
    });
    const body = await result.json();
    if (result.ok) assert.deepEqual(body, { setupRequired: true });
    return result.status;
  }
  async function expectPair(peer) {
    assert.deepEqual(await Promise.all([status(peer), status(peer)]), [200, 200]);
  }
  async function expectOverlap(peers, expected) {
    const actual = await Promise.all(peers.map(status));
    assert.deepEqual(actual.sort(), expected);
  }

  let window = await clock();
  if (window.elapsed > 40_000) {
    await setTimeout(60_000 - window.elapsed + 100);
    window = await clock();
  }
  const ipv6 = "2001:db8:1:2::1";
  for (let i = 0; i < 14; i++) await expectPair(ipv6);
  await expectOverlap([ipv6, "2001:db8:1:2::2", ipv6, "2001:db8:1:2::3"], [200, 200, 429, 429]);
  assert.equal(await status("2001:db8:1:2::4"), 429);
  assert.equal(await status("2001:db8:1:3::1"), 200);
  for (const peer of ["192.0.2.1", "192.0.2.2", "192.0.2.3"]) {
    for (let i = 0; i < 14; i++) await expectPair(peer);
  }
  // There are 115 admissions. Compete for the last five across both processes.
  await expectOverlap(Array.from({ length: 6 }, (_, i) => `198.51.100.${i + 1}`),
    [200, 200, 200, 200, 200, 429]);
  assert.deepEqual(await Promise.all([status("203.0.113.1"), status("203.0.113.2")]), [429, 429]);
  const { rows: [budget] } = await owner.query("select minute, total, clients from public_auth_budget");
  assert.deepEqual(budget.minute, window.minute);
  assert.equal(budget.total, 120);
  assert.equal(budget.clients["2001:db8:1:2::/64"], 30);

  const end = await clock();
  if (+end.minute === +window.minute) await setTimeout(60_000 - end.elapsed + 100);
  await expectPair(ipv6);
  const { rows: [reset] } = await owner.query("select minute, total, clients from public_auth_budget");
  assert.ok(reset.minute > window.minute);
  assert.equal(reset.total, 2);
  assert.deepEqual(reset.clients, { "2001:db8:1:2::/64": 2 });
  console.log("PASS: migration from 0006, limited runtime grants, shared client and deployment quotas, IPv6 /64, and minute rollover.");
} finally {
  await Promise.all(children.map(async ({ child, exited }) => {
    child.kill();
    await exited;
  }));
  try {
    if (ownerConnected) await owner.end();
    await admin.query(`drop database if exists ${database} with (force)`);
    await admin.query(`drop role if exists ${role}`);
  } finally {
    await admin.end();
    await rm(oldMigrations, { recursive: true, force: true });
  }
}
