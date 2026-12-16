import { createHash, randomUUID } from "node:crypto";
import { Storage } from "@google-cloud/storage";
import { db, transaction } from "./db";
import { Problem, uuid } from "./http";
import { audit, requireOpen, type Member } from "./ledger";

const maxBytes = 5 * 1024 * 1024;
let storage: Storage | undefined;

function objectFile(member: Member, journal: string, id: string) {
  const bucket = process.env.NEANDER_STORAGE_BUCKET;
  if (!bucket) throw new Problem(503, "Private storage is unavailable.");
  if (process.env.STORAGE_EMULATOR_HOST && !/^http:\/\/(?:127\.0\.0\.1|localhost):\d+$/.test(process.env.LEDGERWELL_ORIGIN ?? "")) {
    throw new Error("A storage emulator requires a local origin.");
  }
  storage ??= new Storage({ retryOptions: { autoRetry: false }, timeout: 8000 });
  return storage.bucket(bucket).file(`ledgerwell/${member.workspace_id}/${journal}/${id}`);
}

async function contents(request: Request) {
  const reader = request.body?.getReader();
  if (!reader) throw new Problem(400, "Choose a file.");
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new Problem(413, "Choose a file up to 5 MB.");
    }
    chunks.push(value);
  }
  if (total === 0) throw new Problem(400, "The file is empty.");
  return Buffer.concat(chunks, total);
}

function fileName(request: Request) {
  let name: string;
  try {
    name = decodeURIComponent(request.headers.get("x-filename") ?? "").trim();
  } catch {
    throw new Problem(400, "Choose a file with a valid name.");
  }
  if (name.length > 160 || !/^[^\p{C}/\\]+\.(pdf|csv|txt|png|jpe?g)$/iu.test(name)) {
    throw new Problem(400, "Choose a PDF, CSV, text, PNG or JPEG file.");
  }
  return name;
}

async function authorizedJournal(member: Member, journal: string) {
  const result = await db().query(
    "select created_by,posted_at,rejected_at from journals where workspace_id=$1 and id=$2",
    [member.workspace_id,journal]);
  if (!result.rowCount) throw new Problem(404, "Journal unavailable.");
  return result.rows[0];
}

export async function listAttachments(member: Member, input: unknown) {
  const journal = uuid(input);
  await authorizedJournal(member,journal);
  const { rows } = await db().query(
    "select id,name,size from journal_attachments where workspace_id=$1 and journal_id=$2 and stored_at is not null order by created_at,id",
    [member.workspace_id,journal]);
  return rows;
}

export async function putAttachment(member: Member, journalInput: unknown, idInput: unknown, request: Request) {
  const journal = uuid(journalInput);
  const id = uuid(idInput);
  const name = fileName(request);
  await authorizedJournal(member,journal);
  const file = objectFile(member,journal,id);
  const buffer = await contents(request);
  const digest = createHash("sha256").update(buffer).digest("hex");
  const key = [member.workspace_id,journal,id];
  const claimToken = randomUUID();
  const claimKey = [...key, claimToken];
  const claim = await transaction(async client => {
    await requireOpen(client,member);
    const { rows: [entry] } = await client.query(
      "select created_by,posted_at,rejected_at from journals where workspace_id=$1 and id=$2", [member.workspace_id,journal]);
    const { rows: [existing] } = await client.query(
      "select name,size,sha256,actor,stored_at from journal_attachments where workspace_id=$1 and journal_id=$2 and id=$3", key);
    const closed = entry?.rejected_at || entry?.posted_at;
    if (entry?.rejected_at && (!existing || existing.stored_at)) {
      throw new Problem(409, "This journal has been rejected.");
    }
    if (existing) {
      if (existing.actor !== member.uid || existing.sha256 !== digest || existing.name !== name || existing.size !== buffer.length) {
        throw new Problem(409, "That attachment reference is already in use.");
      }
      if (existing.stored_at) return "stored";
    } else {
      if (closed || (entry?.created_by !== member.uid && member.role !== "controller")) {
        throw new Problem(403, "Only the draft creator or a controller can attach supporting files.");
      }
      const usage = await client.query(
        `select count(*) filter(where journal_id=$2)::int as journal_files,
          count(*)::int as workspace_files,coalesce(sum(size),0)::text as bytes
         from journal_attachments where workspace_id=$1`, [member.workspace_id,journal]);
      if (usage.rows[0].journal_files >= 20 || usage.rows[0].workspace_files >= 20000 ||
          BigInt(usage.rows[0].bytes) + BigInt(buffer.length) > 20n * 1024n * 1024n * 1024n) {
        throw new Problem(409, "This workspace has reached its attachment limit.");
      }
      await client.query(
        "insert into journal_attachments (workspace_id,journal_id,id,name,size,sha256,actor) values ($1,$2,$3,$4,$5,$6,$7)",
        [...key,name,buffer.length,digest,member.uid]);
    }

    // Expiry allows recovery after a worker stops. The token fences database writes from an earlier claimant.
    const claimed = await client.query(
      `update journal_attachments set claim_token=$4,claim_expires_at=now()+interval '1 minute'
       where workspace_id=$1 and journal_id=$2 and id=$3 and stored_at is null
         and (claim_expires_at is null or claim_expires_at<=now())`, claimKey);
    if (!claimed.rowCount) throw new Problem(409, "This file is being processed. Retry with the same file.");
    return closed ? "cleanup" : "upload";
  });
  const attachment = { id,name,size:buffer.length };
  if (claim === "stored") return attachment;

  try {
    if (claim === "upload") {
      try {
        await file.save(buffer, { resumable: false, preconditionOpts: { ifGenerationMatch: 0 },
          metadata: { contentType: "application/octet-stream", cacheControl: "private, no-store", metadata: { sha256: digest } } });
      } catch {
        const existing = await file.getMetadata().then(([metadata]) => metadata, () => null);
        if (!existing || existing.metadata?.sha256 !== digest || Number(existing.size) !== buffer.length) {
          throw new Problem(503, "The file has not been confirmed. Retry with the same file.");
        }
      }
    }

    const outcome = await transaction(async client => {
      await requireOpen(client,member);
      const { rows: [current] } = await client.query(
        `select a.stored_at,a.claim_token,j.posted_at,j.rejected_at from journal_attachments a
         join journals j on j.workspace_id=a.workspace_id and j.id=a.journal_id
         where a.workspace_id=$1 and a.journal_id=$2 and a.id=$3 for update of a`, key);
      if (current?.stored_at) return "stored";
      // A newer claimant may have already removed the reservation while this upload was in flight.
      const state = current ?? (await client.query(
        "select posted_at,rejected_at from journals where workspace_id=$1 and id=$2", [member.workspace_id,journal])).rows[0];
      if (state?.rejected_at) return "rejected";
      if (state?.posted_at) return "posted";
      if (current?.claim_token !== claimToken) return "lost";

      await client.query(
        `update journal_attachments set stored_at=now(),claim_token=null,claim_expires_at=null
         where workspace_id=$1 and journal_id=$2 and id=$3 and claim_token=$4`, claimKey);
      await audit(client,member,"journal.attachment_added",id);
      return "stored";
    });
    if (outcome === "stored") return attachment;
    if (outcome === "lost") throw new Problem(409, "This file is being processed. Retry with the same file.");

    // Posting and rejection are terminal. An unpublished object can be cleaned up outside the workspace lock.
    await file.delete({ ignoreNotFound: true });
    await db().query(
      "delete from journal_attachments where workspace_id=$1 and journal_id=$2 and id=$3 and stored_at is null and claim_token=$4",
      claimKey);
    throw new Problem(409, outcome === "rejected" ? "This journal has been rejected." : "The journal has already been posted.");
  } finally {
    await db().query(
      `update journal_attachments set claim_token=null,claim_expires_at=null
       where workspace_id=$1 and journal_id=$2 and id=$3 and claim_token=$4`, claimKey);
  }
}

export async function getAttachment(member: Member, journalInput: unknown, idInput: unknown) {
  const journal = uuid(journalInput);
  const id = uuid(idInput);
  const { rows } = await db().query(
    "select name,size,sha256 from journal_attachments where workspace_id=$1 and journal_id=$2 and id=$3 and stored_at is not null",
    [member.workspace_id,journal,id]);
  if (!rows[0]) throw new Problem(404, "File unavailable.");
  const [bytes] = await objectFile(member,journal,id).download();
  if (bytes.length !== rows[0].size || createHash("sha256").update(bytes).digest("hex") !== rows[0].sha256) {
    throw new Problem(503, "The stored file could not be verified.");
  }
  const safeName = encodeURIComponent(rows[0].name).replace(/['()*]/g, character => "%" + character.charCodeAt(0).toString(16).toUpperCase());
  return new Response(new Uint8Array(bytes), { headers: {
    "Content-Type": "application/octet-stream",
    "Content-Disposition": "attachment; filename*=UTF-8''" + safeName,
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "private, no-store",
  } });
}
