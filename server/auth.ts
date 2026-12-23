import { createHash, randomUUID } from "node:crypto";
import { applicationDefault, getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { cookies } from "next/headers";
import { db, transaction } from "./db";
import { field, Problem } from "./http";
import { audit, seedAccounts, type Member, type Role } from "./ledger";
import { publisherEmail } from "./publisher";

const cookie = "ledgerwell_session";
const sessionSeconds = 3600;

function sessionDigest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

export function configuration() {
  const { NEANDER_AUTH_PROJECT_ID: projectId, NEANDER_AUTH_TENANT_ID: tenantId, NEANDER_AUTH_API_KEY: apiKey } = process.env;
  if (!projectId || !tenantId || !apiKey) throw new Problem(503, "Managed sign-in is unavailable.");
  if (process.env.FIREBASE_AUTH_EMULATOR_HOST && !/^http:\/\/(?:127\.0\.0\.1|localhost):\d+$/.test(process.env.LEDGERWELL_ORIGIN ?? "")) {
    throw new Error("An identity emulator cannot be used in hosted mode.");
  }
  return { projectId, tenantId, apiKey };
}

function tenantAuth() {
  const { projectId, tenantId } = configuration();
  const name = "ledgerwell";
  const app = getApps().find(candidate => candidate.name === name) ??
    initializeApp({ credential: applicationDefault(), projectId }, name);
  return getAuth(app).tenantManager().authForTenant(tenantId);
}

function emailAddress(value: unknown) {
  const email = field(value, "email address", 254).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Problem(400, "Enter a valid email address.");
  return email;
}

export async function signedIn(): Promise<Member & { name: string; email: string; locked_through: string | null; department_code: string | null; department_name: string | null }> {
  const session = (await cookies()).get(cookie)?.value;
  if (!session || session.indexOf("~") !== 36) throw new Problem(401, "Sign in with an email link to continue.");
  const issued = await db().query(
    "select 1 from email_link_sessions where digest=$1 and expires_at > now()", [sessionDigest(session)]);
  if (!issued.rowCount) throw new Problem(401, "Sign in with an email link to continue.");
  const token = session.slice(37);
  const decoded = await tenantAuth().verifyIdToken(token, true).catch((error: { code?: string }) => {
    if (["auth/internal-error", "app/invalid-credential", "app/network-error"].includes(error.code ?? "")) throw error;
    throw new Problem(401, "Sign in again to continue.");
  });
  const { rows } = await db().query(
    `select m.uid,m.workspace_id,m.role,m.email,w.name,w.locked_through::text,m.department_code,d.name as department_name
     from members m join workspaces w on w.id=m.workspace_id
     left join departments d on d.workspace_id=m.workspace_id and d.code=m.department_code
     where m.uid=$1 and m.active`, [decoded.uid]);
  if (!rows[0] || !decoded.email || rows[0].email !== decoded.email.toLowerCase()) {
    throw new Problem(403, "This account has no workspace access.");
  }
  return rows[0];
}

async function identityRequest(action: string, body: Record<string, unknown>) {
  const { tenantId, apiKey } = configuration();
  const emulator = process.env.FIREBASE_AUTH_EMULATOR_HOST;
  const base = emulator ? `http://${emulator}/identitytoolkit.googleapis.com` : "https://identitytoolkit.googleapis.com";
  return fetch(`${base}/v1/accounts:${action}?key=${encodeURIComponent(apiKey)}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...body, tenantId }),
    cache: "no-store",
    signal: AbortSignal.timeout(10000),
  });
}

async function establishSession(token: string, secure: boolean) {
  // A provider token alone cannot establish a Ledgerwell session.
  const session = randomUUID() + "~" + token;
  await transaction(async client => {
    await client.query("delete from email_link_sessions where expires_at <= now()");
    await client.query(
      "insert into email_link_sessions (digest,expires_at) values ($1,now() + $2 * interval '1 second')",
      [sessionDigest(session), sessionSeconds]);
  });
  (await cookies()).set(cookie, session, { httpOnly: true, secure, sameSite: "strict", path: "/", maxAge: sessionSeconds });
  return { signedIn: true };
}

async function signInMember(email: string, uid: string, token: string, secure: boolean) {
  const member = await db().query("select 1 from members where uid=$1 and email=$2 and active", [uid, email]);
  if (!member.rowCount) throw new Problem(403, "This account has no workspace access.");
  return establishSession(token, secure);
}

export async function signOut() {
  const jar = await cookies();
  const session = jar.get(cookie)?.value;
  if (session) await db().query("delete from email_link_sessions where digest=$1", [sessionDigest(session)]);
  jar.delete(cookie);
  return { signedIn: false };
}

async function checkWorkspaceIsUnclaimed() {
  const existing = await db().query("select 1 from workspaces limit 1");
  if (existing.rowCount) throw new Problem(409, "This workspace has already been set up.");
}

export async function requestEmailLink(body: Record<string, unknown>, origin: string, forSetup: boolean) {
  const email = emailAddress(body.email);
  if (forSetup) {
    await checkWorkspaceIsUnclaimed();
    if (email !== await publisherEmail()) return { accepted: true };
  } else {
    const eligible = await db().query(
      "select 1 from members where email=$1 and active union all select 1 from member_invitations where email=$1",
      [email]);
    if (!eligible.rowCount) return { accepted: true };
  }
  await sendEmailLink(email, origin, forSetup);
  return { accepted: true };
}

async function sendEmailLink(email: string, origin: string, forSetup: boolean) {
  const destination = new URL("/", origin);
  destination.searchParams.set("entry", forSetup ? "setup" : "sign-in");
  const sent = await identityRequest("sendOobCode", {
    requestType: "EMAIL_SIGNIN", email, continueUrl: destination.href, canHandleCodeInApp: true,
  });
  if (sent.status === 429) throw new Problem(429, "Wait a moment before requesting another link.");
  if (!sent.ok) throw new Problem(503, "Sign-in links are temporarily unavailable.");
}

async function redeemEmailLink(email: string, body: Record<string, unknown>) {
  const code = field(body.code, "sign-in link code", 2048);
  const response = await identityRequest("signInWithEmailLink", { email, oobCode: code });
  if (response.status >= 500) throw new Problem(503, "Managed sign-in is temporarily unavailable.");
  if (!response.ok) throw new Problem(401, "The link is invalid or expired. Request a new sign-in link.");
  const result = await response.json();
  if (typeof result.idToken !== "string") throw new Problem(503, "Managed sign-in is unavailable.");
  const user = await tenantAuth().verifyIdToken(result.idToken, true).catch(() => null);
  if (!user?.email_verified || user.email?.toLowerCase() !== email) {
    throw new Problem(403, "Verify your email before continuing.");
  }
  return { uid: user.uid, token: result.idToken as string };
}

export async function signInWithLink(body: Record<string, unknown>, secure: boolean) {
  const email = emailAddress(body.email);
  const { uid, token } = await redeemEmailLink(email, body);
  await transaction(async client => {
    const workspace = await client.query(
      `select w.id from workspaces w join member_invitations i on i.workspace_id=w.id
       where i.email=$1 for update of w`, [email]);
    if (!workspace.rowCount) return;
    const { rows: [invite] } = await client.query(
      `delete from member_invitations where workspace_id=$1 and email=$2
       returning workspace_id,role,department_code,invited_by`, [workspace.rows[0].id, email]);
    if (!invite) return;
    if ((await client.query("select 1 from members where uid=$1 or email=$2", [uid, email])).rowCount) {
      throw new Problem(409, "This identity already belongs to a team member.");
    }
    await client.query(
      "insert into members (workspace_id,uid,email,role,department_code) values ($1,$2,$3,$4,$5)",
      [invite.workspace_id, uid, email, invite.role, invite.department_code]);
    await client.query(
      "insert into audit_events (workspace_id,actor,action,target) values ($1,$2,'member.added',$3)",
      [invite.workspace_id, invite.invited_by, uid]);
  });
  return signInMember(email, uid, token, secure);
}

export async function setup(body: Record<string, unknown>, secure: boolean) {
  const email = emailAddress(body.email);
  const name = field(body.name, "workspace name", 80);
  await checkWorkspaceIsUnclaimed();
  if (email !== await publisherEmail()) throw new Problem(403, "Sign in with the email you used to publish Neander Accounting.");
  const { uid, token } = await redeemEmailLink(email, body);
  await transaction(async (client) => {
    await client.query("select pg_advisory_xact_lock(77542305)");
    if ((await client.query("select 1 from workspaces limit 1")).rowCount) throw new Problem(409, "This workspace has already been set up.");
    const workspace = randomUUID();
    await client.query("insert into workspaces (id,name) values ($1,$2)", [workspace, name]);
    await client.query("insert into members (workspace_id,uid,email,role) values ($1,$2,$3,'controller')", [workspace, uid, email]);
    await seedAccounts(client, workspace);
  });
  await establishSession(token, secure);
  return { created: true };
}

export async function inviteMember(member: Member, body: Record<string, unknown>, origin: string) {
  if (member.role !== "controller") throw new Problem(403, "Only a controller can add team members.");
  const email = emailAddress(body.email);
  if ("password" in body) throw new Problem(400, "Team invitations use email links.");
  const role = body.role as Role;
  if (role !== "preparer" && role !== "reviewer" && role !== "department-reader") throw new Problem(400, "Choose a valid role.");
  const department = role === "department-reader" ? field(body.department, "department", 16) : null;
  await transaction(async client => {
    await client.query("select id from workspaces where id=$1 for update", [member.workspace_id]);
    if ((await client.query("select 1 from members where email=$1", [email])).rowCount) {
      throw new Problem(409, "This account is already a team member.");
    }
    if (department && !(await client.query("select 1 from departments where workspace_id=$1 and code=$2", [member.workspace_id, department])).rowCount) {
      throw new Problem(400, "Choose an available department.");
    }
    const invitation = await client.query(
      `insert into member_invitations (workspace_id,email,role,department_code,invited_by)
       values ($1,$2,$3,$4,$5) on conflict (email) do nothing`,
      [member.workspace_id, email, role, department, member.uid]);
    if (!invitation.rowCount) throw new Problem(409, "This address already has a pending invitation.");
    await audit(client, member, "member.invited", email);
  });
  // The recipient can request a fresh link if delivery fails after the invitation commits.
  const linkSent = await sendEmailLink(email, origin, false).then(() => true, () => false);
  return { invited: true, linkSent };
}

export async function cancelInvitation(member: Member, body: Record<string, unknown>) {
  if (member.role !== "controller") throw new Problem(403, "Only a controller can cancel invitations.");
  const email = emailAddress(body.email);
  return transaction(async client => {
    await client.query("select id from workspaces where id=$1 for update", [member.workspace_id]);
    const deleted = await client.query(
      "delete from member_invitations where workspace_id=$1 and email=$2", [member.workspace_id, email]);
    if (!deleted.rowCount) throw new Problem(404, "This invitation is no longer pending. Refresh the team list.");
    await audit(client, member, "member.invitation_cancelled", email);
    return { cancelled: true };
  });
}

export async function setMemberAccess(member: Member, body: Record<string, unknown>) {
  if (member.role !== "controller") throw new Problem(403, "Only a controller can change team access.");
  const email = emailAddress(body.email);
  const active = body.active;
  if (typeof active !== "boolean") throw new Problem(400, "Choose the member's access status.");
  return transaction(async client => {
    const item = await client.query(
      "select uid,active from members where workspace_id=$1 and email=$2 and role<>'controller' for update",
      [member.workspace_id,email]);
    const subject = item.rows[0];
    if (!subject) throw new Problem(404, "Team member unavailable.");
    if (subject.active !== active) {
      await client.query("update members set active=$3 where workspace_id=$1 and uid=$2",
        [member.workspace_id,subject.uid,active]);
      await audit(client,member,active ? "member.enabled" : "member.disabled",subject.uid);
    }
    return { active };
  });
}
