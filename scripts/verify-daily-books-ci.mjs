import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { deleteApp, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { freePort, waitReady } from "./test-server.mjs";

const emulator = process.env.FIREBASE_AUTH_EMULATOR_HOST;
const project = process.env.NEANDER_AUTH_PROJECT_ID;
assert.ok(/^127\.0\.0\.1:\d+$/.test(emulator ?? "") && project?.startsWith("demo-"));
const identity = initializeApp({ projectId: project });
const { tenantId } = await getAuth(identity).tenantManager().createTenant({
  displayName: "ledgerwell-test",
  emailSignInConfig: { enabled: true, passwordRequired: false },
});
await deleteApp(identity);

const port = await freePort();
const origin = `http://127.0.0.1:${port}`;
const email = "publisher@ledgerwell.example";
const publisher = createServer((request, reply) => {
  if (request.method !== "POST" || request.url !== "/cloud/auth/first-publisher") {
    reply.writeHead(404).end();
    return;
  }
  reply.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ email }));
});
publisher.listen(0, "127.0.0.1");
await once(publisher, "listening");

Object.assign(process.env, {
  LEDGERWELL_ORIGIN: origin,
  LEDGERWELL_TEST_ORIGIN: origin,
  LEDGERWELL_TEST_EMAIL: email,
  NEANDER_AUTH_TENANT_ID: tenantId,
  NEANDER_AUTH_API_KEY: randomUUID(),
  NEANDER_AUTH_FIRST_PUBLISHER_URL: `http://127.0.0.1:${publisher.address().port}/cloud/auth/first-publisher`,
});
const app = spawn(process.execPath, [".next/standalone/server.js"], {
  env: { ...process.env, HOSTNAME: "127.0.0.1", PORT: String(port) },
  stdio: "inherit",
});
const stopped = once(app, "close");
try {
  await waitReady(origin, () => app.exitCode !== null || app.signalCode !== null);
  await import("./verify-daily-books.mjs");
} finally {
  app.kill();
  publisher.close();
  await stopped;
}
