import { GoogleAuth } from "google-auth-library";
import { Problem } from "./http";

const google = new GoogleAuth();
const path = "/cloud/auth/first-publisher";
let pendingPublisher: Promise<string> | undefined;

export function publisherEmail() {
  return pendingPublisher ??= lookupPublisherEmail().finally(() => { pendingPublisher = undefined; });
}

async function lookupPublisherEmail() {
  const address = process.env.NEANDER_AUTH_FIRST_PUBLISHER_URL;
  if (!address) throw new Problem(503, "Publish Ledgerwell in Neander before setting up your workspace.");
  const url = URL.parse(address);
  if (!url) throw new Problem(503, "Workspace setup is temporarily unavailable.");
  const localFixture = Boolean(process.env.FIREBASE_AUTH_EMULATOR_HOST)
    && /^http:\/\/(?:127\.0\.0\.1|localhost):\d+$/.test(process.env.LEDGERWELL_ORIGIN ?? "")
    && url.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname);
  if ((!localFixture && url.protocol !== "https:") || url.pathname !== path || url.username || url.password || url.search || url.hash) {
    throw new Problem(503, "Workspace setup is temporarily unavailable.");
  }

  let response: Response;
  try {
    const token = localFixture ? undefined
      : await (await google.getIdTokenClient(url.href)).idTokenProvider.fetchIdToken(url.href);
    response = await fetch(url, {
      method: "POST",
      headers: token ? { authorization: `Bearer ${token}` } : undefined,
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    throw new Problem(503, "Workspace setup is temporarily unavailable.");
  }
  if (response.status === 409) {
    throw new Problem(409, "The original publisher needs to verify their account in Neander before workspace setup.");
  }
  if (!response.ok) throw new Problem(503, "Workspace setup is temporarily unavailable.");
  const result = await response.json();
  if (typeof result?.email !== "string") throw new Problem(503, "Workspace setup is temporarily unavailable.");
  return result.email;
}
