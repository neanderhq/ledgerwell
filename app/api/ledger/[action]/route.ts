import { bankRulePreview, bankRules, saveBankRule } from "@/server/bank-rules";
import { cancelInvitation, inviteMember, requestEmailLink, setMemberAccess, setup, signedIn, signInWithLink, signOut } from "@/server/auth";
import { candidates, confirmMatches, importStatement, listStatements, previewMatches, previewReconciliationReview, previewStatement, reconcile, statementDetails, updateMatch, voidStatement } from "@/server/banking";
import { reconciliationCsv, reconciliationReport } from "@/server/reconciliation-report";
import { payoutSources } from "@/server/payouts";
import { createOpenItem, listInvoiceDrafts, listOpenItems, listSuppliers, recordAchBatch, recordSettlement, updateInvoiceDraft } from "@/server/open-items";
import { allocateCustomerReceipt, createCustomerReceipt, receivablesTieOut } from "@/server/customer-receipts";
import { financialStatements } from "@/server/statements";
import { batchDetail, importBatch, listBatches, postBatch, rejectBatch } from "@/server/journal-batches";
import { taxReport, vendorReport } from "@/server/jurisdictions/us";
import { listAttachments } from "@/server/attachments";
import { db } from "@/server/db";
import { Problem, uuid } from "@/server/http";
import { addAccount, addDepartment, addStoreLocation, draft, entries, lockPeriod, post, reject, reverse, storeLocations, trialBalance } from "@/server/ledger";

type Context = { params: Promise<{ action: string }> };
export const dynamic = "force-dynamic";

function response(body: unknown, status = 200) {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

async function handle(read: () => Promise<Response>) {
  try {
    return await read();
  } catch (error) {
    if (error instanceof Problem) return response({ message: error.message, code: error.code }, error.status);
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
      return response({ setupRequired: !result.rows[0].initialized });
    }
    const member = await signedIn();
    if (action === "workspace") return response(member);
    if (member.role === "department-reader") {
      if (action !== "financial-statements" || !member.department_code) {
        throw new Problem(403, "This account can view its department report only.");
      }
      const params = new URL(request.url).searchParams;
      if (params.has("department") && params.get("department") !== member.department_code) {
        throw new Problem(403, "This account is assigned to a different department.");
      }
      if (params.has("location")) throw new Problem(403, "This account can view its department report only.");
      return response(await financialStatements(member,params.get("from"),params.get("through"),member.department_code));
    }
    if (action === "journals") return response(await entries(member));
    if (action === "store-locations") return response(await storeLocations(member));
    if (action === "journal") {
      const [journal] = await entries(member, uuid(new URL(request.url).searchParams.get("id")));
      if (!journal) throw new Problem(404, "This journal is unavailable.");
      return response(journal);
    }
    if (action === "departments") {
      const { rows } = await db().query("select code,name from departments where workspace_id=$1 order by code", [member.workspace_id]);
      return response(rows);
    }
    if (action === "us-tax-report" || action === "us-vendor-report") {
      if (member.role === "preparer") throw new Problem(403, "Only reviewers can run tax reports.");
      const params = new URL(request.url).searchParams;
      return response(action === "us-tax-report"
        ? await taxReport(member, { from: params.get("from"), through: params.get("through") })
        : await vendorReport(member, params.get("year")));
    }
    if (action === "accounts") {
      const { rows } = await db().query("select code,name,kind,bank_account,unapplied_receipts from accounts where workspace_id=$1 order by code", [member.workspace_id]);
      return response(rows);
    }
    if (action === "financial-statements") {
      const params = new URL(request.url).searchParams;
      return response(await financialStatements(member, params.get("from"), params.get("through"), params.get("department"), params.get("location")));
    }
    if (action === "trial-balance") return response(await trialBalance(member, new URL(request.url).searchParams.get("date")));
    if (action === "receivables-tie-out") return response(await receivablesTieOut(member, new URL(request.url).searchParams.get("date")));
    if (action === "open-items") return response(await listOpenItems(member, new URL(request.url).searchParams.get("date")));
    if (action === "suppliers") return response(await listSuppliers(member));
    if (action === "invoice-drafts") return response(await listInvoiceDrafts(member));
    if (action === "batch-detail") return response(await batchDetail(member, new URL(request.url).searchParams.get("id")));
    if (action === "attachments") return response(await listAttachments(member,new URL(request.url).searchParams.get("journal")));
    if (action === "journal-batches") return response(await listBatches(member));
    if (action === "bank-rules") return response(await bankRules(member));
    if (action === "bank-rule-preview") return response(await bankRulePreview(member, new URL(request.url).searchParams.get("id")));
    if (action === "bank-match-preview") return response(await previewMatches(member, new URL(request.url).searchParams.get("id")));
    if (action === "statements") return response(await listStatements(member));
    if (action === "reconciliation-review") return response(await previewReconciliationReview(member, new URL(request.url).searchParams.get("id")));
    if (action === "reconciliation-report" || action === "reconciliation-export") {
      const query = new URL(request.url).searchParams;
      const report = await reconciliationReport(member, query.get("id"), query.get("view") === "original");
      return action === "reconciliation-export" ? reconciliationCsv(report) : response(report);
    }
    if (action === "payout-sources") return response(await payoutSources(member, new URL(request.url).searchParams));
    if (action === "statement" || action === "bank-candidates") {
      const query = new URL(request.url).searchParams;
      return response(action === "statement" ?
        await statementDetails(member, query.get("id")) :
        await candidates(member, query.get("id"), query.get("reference")));
    }
    if (action === "team") {
      if (member.role !== "controller") throw new Problem(403, "Only a controller can view the team.");
      const { rows } = await db().query(
        `select m.email,m.role,m.active,false as pending,d.name as department
         from members m left join departments d on d.workspace_id=m.workspace_id and d.code=m.department_code
         where m.workspace_id=$1
         union all
         select i.email,i.role,false,true,d.name
         from member_invitations i left join departments d on d.workspace_id=i.workspace_id and d.code=i.department_code
         where i.workspace_id=$1 order by email`, [member.workspace_id]);
      return response(rows);
    }
    return response({ message: "Page unavailable." }, 404);
  });
}

async function readForm(request: Request, limit: number) {
  const reader = request.body?.getReader();
  if (!reader) return {};
  const decoder = new TextDecoder();
  let bytes = 0;
  let raw = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > limit) {
      await reader.cancel();
      throw new Problem(413, "This form is too large.");
    }
    raw += decoder.decode(value, { stream: true });
  }
  raw += decoder.decode();
  try {
    const body = JSON.parse(raw || "{}");
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error();
    return body as Record<string, unknown>;
  } catch {
    throw new Problem(400, "Enter valid form values.");
  }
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
    const bodyLimit = action === "bank-match-confirm" ? 72000 : 32768;
    const body = await readForm(request, ["bank-import", "bank-import-preview", "batch-import"].includes(action) ? 512000 : bodyLimit);
    if (action === "sign-in") throw new Problem(401, "Sign in with a link sent to your email.");
    if (action === "send-setup-link" || action === "send-sign-in-link") {
      return response(await requestEmailLink(body, expected, action === "send-setup-link"));
    }
    if (action === "redeem-sign-in-link") return response(await signInWithLink(body, expected.startsWith("https:")));
    if (action === "sign-out") return response(await signOut());
    if (action === "setup") return response(await setup(body, expected.startsWith("https:")), 201);
    const member = await signedIn();
    if (member.role === "department-reader") throw new Problem(403, "Department report access is read-only.");
    if (action === "open-item") return response(await createOpenItem(member, body), 201);
    if (action === "invoice-draft-update") return response(await updateInvoiceDraft(member, body));
    if (action === "batch-ach") return response(await recordAchBatch(member, body), 201);
    if (action === "customer-receipt") return response(await createCustomerReceipt(member, body), 201);
    if (action === "receipt-allocation") return response(await allocateCustomerReceipt(member, body), 201);
    if (action === "settlement") return response(await recordSettlement(member, body), 201);
    if (action === "batch-import") return response(await importBatch(member, body), 201);
    if (action === "batch-post") return response(await postBatch(member, body.id));
    if (action === "batch-reject") return response(await rejectBatch(member, body.id));
    if (action === "bank-rule") return response(await saveBankRule(member, body));
    if (action === "bank-import-preview") return response(await previewStatement(member, body));
    if (action === "bank-import") return response(await importStatement(member, body), 201);
    if (action === "bank-match") return response(await updateMatch(member, body));
    if (action === "bank-match-confirm") return response(await confirmMatches(member, body));
    if (action === "bank-rule-match") return response(await updateMatch(member, body, true));
    if (action === "bank-reconcile") return response(await reconcile(member, body.id, body.matchRevision, body.reviewToken));
    if (action === "bank-void") return response(await voidStatement(member, body));
    if (action === "department") return response(await addDepartment(member, body), 201);
    if (action === "store-location") return response(await addStoreLocation(member, body), 201);
    if (action === "account") return response(await addAccount(member, body), 201);
    if (action === "member-access") return response(await setMemberAccess(member,body));
    if (action === "member") return response(await inviteMember(member, body, expected), 201);
    if (action === "member-invitation-cancel") return response(await cancelInvitation(member, body));
    if (action === "draft") return response(await draft(member, body), 201);
    if (action === "opening-balance") return response(await draft(member, body, true), 201);
    if (action === "post") return response(await post(member, body.id, body.revision));
    if (action === "reject") return response(await reject(member, body.id));
    if (action === "reverse") return response(await reverse(member, body), 201);
    if (action === "lock") return response(await lockPeriod(member, body.date));
    return response({ message: "Page unavailable." }, 404);
  });
}
