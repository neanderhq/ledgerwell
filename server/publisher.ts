import { isAbsolute } from "node:path";
import { Problem } from "./http";

const path = "/cloud/auth/first-publisher";
const unavailable = "Workspace setup is temporarily unavailable.";

// Neander mounts these modules after the standalone application has been built.
const requireRuntime = process.getBuiltinModule("module").createRequire("/run/secrets/package.json");

async function previewOwner() {
  const helper = process.env.NEANDER_PREVIEW_ACCOUNT_LINK_HELPER;
  if (!helper) throw new Problem(503, "Publish Neander Accounting in Neander before setting up your workspace.");
  if (!isAbsolute(helper)) throw new Problem(503, unavailable);
  let email: unknown;
  try {
    const adapter = requireRuntime(helper) as { requestPreviewOwner: () => Promise<string | null> };
    email = await adapter.requestPreviewOwner();
  } catch {
    throw new Problem(503, unavailable);
  }
  if (email === null) throw new Problem(403, "Only the project owner can set up Neander Accounting in Preview.");
  if (typeof email !== "string" || !email.trim()) throw new Problem(503, unavailable);
  return email;
}

export async function publisherEmail() {
  const address = process.env.NEANDER_AUTH_FIRST_PUBLISHER_URL;
  if (address === undefined) return previewOwner();
  const url = URL.parse(address);
  if (!url || url.pathname !== path || url.href !== url.origin + path) {
    throw new Problem(503, unavailable);
  }
  const mode = process.env.NEANDER_AUTH_CREDENTIAL_MODE;
  const localFixture = mode === undefined
    && /^127\.0\.0\.1:\d+$/.test(process.env.FIREBASE_AUTH_EMULATOR_HOST ?? "")
    && process.env.NEANDER_AUTH_PROJECT_ID?.startsWith("demo-")
    && /^http:\/\/(?:127\.0\.0\.1|localhost):\d+$/.test(process.env.LEDGERWELL_ORIGIN ?? "")
    && url.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname);

  let response: Response;
  try {
    if (localFixture) {
      response = await fetch(url, {
        method: "POST", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(8000),
      });
    } else {
      const runtime = URL.parse(process.env.NEANDER_PUBLISHED_RUNTIME_URL ?? "");
      if (mode !== "app-pass" || url.protocol !== "https:" || runtime?.href !== `${url.origin}/`) {
        throw new Problem(503, unavailable);
      }
      const adapter = requireRuntime("./publisher.cjs") as { requestFirstPublisher: () => Promise<Response> };
      response = await adapter.requestFirstPublisher();
    }
  } catch {
    throw new Problem(503, unavailable);
  }
  if (response.status === 409) {
    throw new Problem(409, "The original publisher needs to verify their account in Neander before workspace setup.");
  }
  if (!response.ok) throw new Problem(503, unavailable);
  const result = await response.json().catch(() => null);
  if (typeof result?.email !== "string" || !result.email.trim()) throw new Problem(503, unavailable);
  return result.email;
}
