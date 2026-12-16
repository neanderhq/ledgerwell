import { createHash } from "node:crypto";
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
  const alreadyStored = await transaction(async client => {
    await requireOpen(client,member);
    const { rows: [entry] } = await client.query(
      "select created_by,posted_at,rejected_at from journals where workspace_id=$1 and id=$2", [member.workspace_id,journal]);
    const { rows } = await client.query(
      "select name,size,sha256,actor,stored_at from journal_attachments where workspace_id=$1 and journal_id=$2 and id=$3",
      [member.workspace_id,journal,id]);
    const existing = rows[0];
    // An identical retry can clean up an unfinished reservation after rejection.
    if (entry?.rejected_at && (!existing || existing.stored_at)) {
      throw new Problem(409, "This journal has been rejected.");
    }
    if (existing) {
      if (existing.actor !== member.uid || existing.sha256 !== digest || existing.name !== name || existing.size !== buffer.length) {
        throw new Problem(409, "That attachment reference is already in use.");
      }
      return Boolean(existing.stored_at);
    }
    if (entry?.posted_at || (entry?.created_by !== member.uid && member.role !== "controller")) {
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
      [member.workspace_id,journal,id,name,buffer.length,digest,member.uid]);
    return false;
  });
  if (!alreadyStored) {
    const finalized = await transaction(async client => {
      // The committed reservation survives a failed upload. Lock it before writing
      // so a retry cannot write while another request is cleaning up the object.
      const reservation = await client.query(
        `select a.stored_at,j.rejected_at from journal_attachments a
         join journals j on j.workspace_id=a.workspace_id and j.id=a.journal_id
         where a.workspace_id=$1 and a.journal_id=$2 and a.id=$3 for update of a`,
        [member.workspace_id,journal,id]);
      if (!reservation.rowCount) return false;
      if (reservation.rows[0].stored_at) return true;

      if (!reservation.rows[0].rejected_at) {
        try {
          await file.save(buffer, { resumable: false, preconditionOpts: { ifGenerationMatch: 0 },
            metadata: { contentType: "application/octet-stream", cacheControl: "private, no-store", metadata: { sha256: digest } } });
        } catch {
          // If the initial create committed, verify those bytes before finalizing it.
          const existing = await file.getMetadata().then(([metadata]) => metadata, () => null);
          if (!existing || existing.metadata?.sha256 !== digest || Number(existing.size) !== buffer.length) {
            throw new Problem(503, "The file has not been confirmed. Retry with the same file.");
          }
        }
      }

      await requireOpen(client,member);
      const updated = await client.query(
        `update journal_attachments a set stored_at=now() from journals j
         where a.workspace_id=$1 and a.journal_id=$2 and a.id=$3 and a.stored_at is null
           and j.workspace_id=a.workspace_id and j.id=a.journal_id and j.posted_at is null and j.rejected_at is null`,
        [member.workspace_id,journal,id]);
      if (updated.rowCount) {
        await audit(client,member,"journal.attachment_added",id);
        return true;
      }

      // Keep the reservation available for retry until object cleanup succeeds.
      await file.delete({ ignoreNotFound: true });
      await client.query(
        "delete from journal_attachments where workspace_id=$1 and journal_id=$2 and id=$3 and stored_at is null",
        [member.workspace_id,journal,id]);
      return false;
    });
    if (!finalized) {
      const journalState = await authorizedJournal(member,journal);
      throw new Problem(409, journalState.rejected_at ? "This journal has been rejected." : "The journal has already been posted.");
    }
  }
  return { id,name,size:buffer.length };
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
