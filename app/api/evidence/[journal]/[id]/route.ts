import { signedIn } from "@/server/auth";
import { getAttachment, putAttachment } from "@/server/attachments";
import { Problem } from "@/server/http";

export const dynamic = "force-dynamic";
type Context = { params: Promise<{ journal: string; id: string }> };
const headers = { "cache-control": "no-store" };

async function attempt(handler: () => Promise<Response>) {
  try {
    return await handler();
  } catch (error) {
    if (error instanceof Problem) return Response.json({ message: error.message }, { status: error.status, headers });
    return Response.json({ message: "The file is temporarily unavailable." }, { status: 503, headers });
  }
}

export function GET(_: Request, context: Context) {
  return attempt(async () => {
    const member = await signedIn();
    if (member.role === "department-reader") throw new Problem(403, "Department report access is read-only.");
    const { journal,id } = await context.params;
    return getAttachment(member,journal,id);
  });
}

export function POST(request: Request, context: Context) {
  return attempt(async () => {
    const expected = process.env.LEDGERWELL_ORIGIN ?? new URL(request.url).origin;
    if (request.headers.get("origin") !== expected) throw new Problem(403, "Reload the workspace before continuing.");
    const member = await signedIn();
    if (member.role === "department-reader") throw new Problem(403, "Department report access is read-only.");
    const { journal,id } = await context.params;
    return Response.json(await putAttachment(member,journal,id,request), { status: 201, headers });
  });
}
