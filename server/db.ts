import { Pool, type PoolClient } from "pg";
import { Problem } from "./http";

let pool: Pool | undefined;
export function db() {
  if (!process.env.DATABASE_URL) throw new Problem(503, "The workspace database is unavailable.");
  return pool ??= new Pool({ connectionString: process.env.DATABASE_URL, max: 10, connectionTimeoutMillis: 5000 });
}

export async function transaction<T>(work: (client: PoolClient) => Promise<T>) {
  const client = await db().connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
