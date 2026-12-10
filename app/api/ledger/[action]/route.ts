import { addMember, setup, signedIn, signIn, signOut } from "@/server/auth";
import { db } from "@/server/db";
import { Problem } from "@/server/http";
import { draft, entries, lockPeriod, post, reverse, trialBalance } from "@/server/ledger";

type Context = { params: Promise<{ action: string }> };
export const dynamic = "force-dynamic";

function response(body: unknown, status = 200) {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

async function handle(read: () => Promise<Response>) {
  try {
    return await read();
  } catch (error) {
    if (error instanceof Problem) return response({ message: error.message }, error.status);
    console.error("Ledger request failed", error instanceof Error ? error.name : "RequestError");
    return response({ message: "The request could not be completed. Try again." }, 500);
  }
}

export function GET(request: Request, context: Context) {
  return handle(async () => {
    const { action } = await context.params;
    if (action === "setup-status") {
      const dbConfigured = Boolean(process.env.DATABASE_URL);
      if (!dbConfigured) return response({ setupRequired: false });
      const result = await db().query("select exists (select from workspaces) as initialized");
      return response({ setupRequired: !result.rows[0].initialized && Boolean(process.env.COMPANY_SETUP_KEY) });
    }
    const member = await signedIn();
    if (action === "workspace") return response(member);
    if (action === "journals") return response(await entries(member));
    if (action === "accounts") {
      const { rows } = await db().query("select code,name,kind from accounts where workspace_id=$1 order by code", [member.workspace_id]);
      return response(rows);
    }
    if (action === "trial-balance") return response(await trialBalance(member, new URL(request.url).searchParams.get("date")));
    if (action === "team") {
      if (member.role !== "controller") throw new Problem(403, "Only a controller can view the team.");
      const { rows } = await db().query("select email,role from members where workspace_id=$1 order by email", [member.workspace_id]);
      return response(rows);
    }
    return response({ message: "Page unavailable." }, 404);
  });
}

export function POST(request: Request, context: Context) {
  return handle(async () => {
    const { action } = await context.params;
    const origin = request.headers.get("origin");
    const expected = process.env.LEDGERWELL_ORIGIN ?? new URL(request.url).origin;
    if (origin !== expected) throw new Problem(403, "Reload the workspace before continuing.");
    if (!request.headers.get("content-type")?.startsWith("application/json")) {
      throw new Problem(415, "Send the form as JSON.");
    }
    const raw = await request.text();
    if (raw.length > 32768) throw new Problem(413, "This form is too large.");
    let body;
    try {
      body = JSON.parse(raw || "{}");
    } catch {
      throw new Problem(400, "Enter valid form values.");
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Problem(400, "Enter valid form values.");
    if (action === "sign-in") return response(await signIn(body, expected.startsWith("https:")));
    if (action === "sign-out") return response(await signOut());
    if (action === "setup") return response(await setup(body), 201);
    const member = await signedIn();
    if (action === "member") return response(await addMember(member, body), 201);
    if (action === "draft") return response(await draft(member, body), 201);
    if (action === "post") return response(await post(member, body.id));
    if (action === "reverse") return response(await reverse(member, body), 201);
    if (action === "lock") return response(await lockPeriod(member, body.date));
    return response({ message: "Page unavailable." }, 404);
  });
}
