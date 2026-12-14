import { randomBytes, scrypt } from "node:crypto";

const cost = 2 ** 17;
const blockSize = 8;
const keyLength = 32;
let hashing = false;

export async function importTenantPasswordUser(
  { projectId, tenantId }: { projectId: string; tenantId: string },
  { uid, email, password }: { uid: string; email: string; password: string },
  accessToken: () => Promise<string>,
) {
  if (!/^[a-z0-9-]+$/.test(projectId) || !/^[A-Za-z0-9_-]+$/.test(tenantId) ||
      !uid || uid.length > 128 || password.length < 6 || password.length > 128) {
    throw new Error("Invalid managed password enrollment.");
  }

  // Each standard scrypt hash needs 128 MiB. Bound concurrent work in this process.
  if (hashing) throw new Error("Managed password enrollment is busy.");
  const salt = randomBytes(16);
  hashing = true;
  let hash: Buffer;
  try {
    hash = await new Promise<Buffer>((resolve, reject) => {
      scrypt(password, salt, keyLength, { N: cost, r: blockSize, p: 1, maxmem: 256 * 1024 * 1024 },
        (error, key) => error ? reject(error) : resolve(key));
    });
  } finally {
    hashing = false;
  }

  const endpoint = `https://identitytoolkit.googleapis.com/v1/projects/${projectId}/tenants/${tenantId}/accounts:batchCreate`;
  try {
    const token = await accessToken();
    if (!token) throw new Error();
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        hashAlgorithm: "STANDARD_SCRYPT",
        cpuMemCost: cost,
        blockSize,
        parallelization: 1,
        dkLen: keyLength,
        sanityCheck: true,
        allowOverwrite: false,
        users: [{ localId: uid, email, passwordHash: hash.toString("base64"), salt: salt.toString("base64") }],
      }),
      redirect: "error",
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new Error();
    const result: unknown = await response.json();
    if (!result || typeof result !== "object" || Array.isArray(result) ||
        ("error" in result && (!Array.isArray(result.error) || result.error.length > 0))) {
      throw new Error();
    }
  } catch {
    // Provider responses can include account details.
    throw new Error("Managed password enrollment is unavailable.");
  }
}
