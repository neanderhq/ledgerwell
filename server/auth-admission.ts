import { isIP } from "node:net";
import { Pool } from "pg";
import { Problem } from "./http";

const perClient = 30;
const perDeployment = 120;
const maxPending = 8;
let pool: Pool | undefined;
let pending = 0;

export async function admitPublicAuth(request: Request) {
  if (pending >= maxPending) throw new Problem(429, "Too many attempts. Try again shortly.");
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Problem(503, "The workspace database is unavailable.");

  // Managed ingress appends the peer address. Use only its final entry, and
  // group requests without a usable ingress address in one shared bucket.
  const forwarded = request.headers.get("x-forwarded-for") ?? "";
  const peer = forwarded.slice(forwarded.lastIndexOf(",") + 1).trim();
  const client = process.env.LEDGERWELL_ORIGIN?.startsWith("https:") && isIP(peer) && !peer.includes("%") ? peer : null;

  let admitted: number | null;
  pending++;
  try {
    pool ??= new Pool({ connectionString, max: 2, connectionTimeoutMillis: 1000, query_timeout: 2000 });
    // PostgreSQL rechecks the limits after a concurrent update to the row.
    // At most one key per admitted request is kept, all in the current minute.
    ({ rowCount: admitted } = await pool.query(`
      with budget as (
        select date_trunc('minute', statement_timestamp()) as minute,
          coalesce(network(set_masklen($1::inet, case when family($1::inet) = 6 then 64 else 32 end))::text, 'unknown') as client
      )
      update public_auth_budget as b
      set minute = greatest(b.minute, budget.minute),
        total = case when b.minute < budget.minute then 1 else b.total + 1 end,
        clients = case when b.minute < budget.minute then jsonb_build_object(budget.client, 1)
          else b.clients || jsonb_build_object(budget.client, coalesce((b.clients ->> budget.client)::int, 0) + 1) end
      from budget
      where b.minute < budget.minute
        or (b.total < $2 and coalesce((b.clients ->> budget.client)::int, 0) < $3)
    `, [client, perDeployment, perClient]));
  } catch {
    throw new Problem(503, "Sign-in is temporarily unavailable.");
  } finally {
    pending--;
  }
  if (!admitted) throw new Problem(429, "Too many attempts. Try again shortly.");
}
