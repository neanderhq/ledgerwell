import { configuration } from "@/server/auth";
import { db } from "@/server/db";

export const dynamic = "force-dynamic";
export async function GET() {
  try {
    configuration();
    await db().query("select 1 from workspaces limit 1");
    return Response.json({ ready: true });
  } catch {
    return Response.json({ ready: false }, { status: 503 });
  }
}
