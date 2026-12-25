"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { hasReversibleLines } from "@/lib/journal-lines";
import { Field, WorkspaceForm } from "./forms";
import { Entry } from "./entry";
import { BankRules } from "./bank-rules";
import { Aging, BillEntry, InvoiceDrafts, JournalLink, InvoiceEntry, postedInvoiceGuidance, type Supplier } from "./open-items";
import { Statements } from "./statements";
import { BatchDetail, BatchImport, type Batch } from "./batches";
import { AddDepartment, DepartmentField, departmentLabel, type Department } from "./departments";
import { AddStoreLocation, StoreLocationField } from "./store-locations";
import { Attachments } from "./attachments";
import { TaxHandoff } from "./tax-handoff";
import { AccountForm } from "./account-form";
import { ImportStatementForm, StatementPanel, type Statement } from "./banking";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter,
  AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { spreadsheetText } from "./forms";
import { Label } from "@/components/ui/label";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { Line, StoreLocation } from "@/server/ledger";
import { ACCOUNT_CLASSIFICATIONS, CONTROL_ACCOUNTS } from "@/lib/ledger-accounts";
import { AttioFramework, type AttioFrameworkModel, type FrameworkRecord } from "@/src/neander-design-pack/attio/2.0.0/AttioFramework";

type Account = { code: string; name: string; kind: keyof typeof ACCOUNT_CLASSIFICATIONS; bank_account: boolean; unapplied_receipts: boolean };
type PaymentAllocation = { id: string; reference: string; cents: string };
type Journal = { id: string; book_date: string; memo: string; created_by: string; posted_at: string | null; rejected_at: string | null; batch_id: string | null; standalone: boolean; opening_balance: boolean; receipt_journal: boolean; receipt_reviewer: string | null; receipt_allocation: { receipt: string; receiptReference: string; invoice: string; invoiceReference: string } | null; is_invoice: boolean; tax_bearing: boolean; revision: string; allocations?: PaymentAllocation[] | null; lines: Line[]; location: string | null };
type Member = { name: string; uid: string; email: string; role: "controller" | "reviewer" | "preparer" | "department-reader"; locked_through: string | null; department_code: string | null; department_name: string | null };
type MemberRow = Pick<Member, "email" | "role"> & { active: boolean; pending: boolean; department: string | null };
type Balance = Account & { cents: string };

const today = () => new Date().toISOString().slice(0, 10);

class RequestError extends Error {
  constructor(public status: number, message: string, public code?: string) {
    super(message);
  }
}

async function load<T>(action: string, body?: Record<string, unknown>): Promise<T> {
  const result = await fetch("/api/ledger/" + action, body ? {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  } : undefined);
  const value = await result.json();
  if (!result.ok) throw new RequestError(result.status, value.message, value.code);
  return value;
}

function amount(value: string) {
  const cents = BigInt(value);
  const absolute = cents < 0n ? -cents : cents;
  return (cents < 0n ? "−" : "") + "$" + (absolute / 100n).toLocaleString("en-US") + "." + String(absolute % 100n).padStart(2, "0");
}

type DraftLine = { id: number; debit: string; credit: string };

function draftLine(id: number): DraftLine {
  return { id, debit: "", credit: "" };
}

function readDraftAmount(row: DraftLine) {
  const debit = row.debit.trim();
  const credit = row.credit.trim();
  if (debit && credit) return { error: "Enter either a debit or a credit on this line." };
  const value = debit || credit;
  if (!value) return { error: "Enter a debit or credit on this line." };
  if (!/^\d{1,12}(\.\d{1,2})?$/.test(value)) {
    return { error: "Enter a positive amount with up to 12 digits before the decimal and up to two decimal places." };
  }
  const [whole, fraction = ""] = value.split(".");
  const cents = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0"));
  if (cents === 0n) return { error: "Enter an amount greater than zero." };
  return { cents: debit ? cents : -cents, signedAmount: debit ? debit : "-" + credit };
}

function journalTotals(lines: bigint[]) {
  let debit = 0n;
  let credit = 0n;
  for (const cents of lines) {
    if (cents > 0n) debit += cents;
    else credit -= cents;
  }
  return { debit, credit, difference: debit - credit };
}

function JournalTotals({ totals, feedback }: { totals: ReturnType<typeof journalTotals>; feedback?: string }) {
  const { debit, credit, difference } = totals;
  return <section aria-label="Journal totals" className="grid gap-2 rounded-md border p-3">
    <dl className="grid gap-2 sm:grid-cols-3">
      {[
        { label: "Total debits", cents: debit },
        { label: "Total credits", cents: credit },
        { label: "Difference", cents: difference < 0n ? -difference : difference },
      ].map(({ label, cents }) => <div key={label} className="min-w-0">
        <dt className="text-sm text-muted-foreground">{label}</dt>
        <dd className="wrap-anywhere text-sm font-medium tabular-nums">{amount(String(cents))}</dd>
      </div>)}
    </dl>
    {feedback && <p role="status" className="text-sm">{feedback}</p>}
  </section>;
}

type DraftFormProps = { accounts: Account[]; departments: Department[]; locations: StoreLocation[]; refresh: () => Promise<void> };

function DraftForm({ accounts, departments, locations, refresh, openingBalance = false, onPendingChange }: DraftFormProps & {
  openingBalance?: boolean; onPendingChange?: (pending: boolean) => void;
}) {
  const [rows, setRows] = useState(() => [draftLine(0), draftLine(1)]);
  const [next, setNext] = useState(2);
  const [savedId, setSavedId] = useState("");
  const [id, setId] = useState("");
  const [showErrors, setShowErrors] = useState(false);
  const amounts = rows.map(readDraftAmount);
  const incomplete = amounts.some(entry => entry.error);
  const totals = journalTotals(amounts.map(entry => entry.cents ?? 0n));
  const feedback = incomplete ? "Totals include valid amounts only." :
    totals.difference > 0n ? "Debits exceed credits." :
      totals.difference < 0n ? "Credits exceed debits." : "Debits and credits balance.";
  const confirmation = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (openingBalance && savedId) confirmation.current?.focus();
  }, [openingBalance, savedId]);
  if (openingBalance && savedId) return <>
    <p ref={confirmation} tabIndex={-1} role="status" className="text-sm">Draft saved. Ask a reviewer to post it.</p>
    <JournalLink id={savedId}>View opening-balance draft</JournalLink>
  </>;
  return <WorkspaceForm key={savedId} label={openingBalance ? "Save opening-balance draft" : "Save draft"} errorAction={error =>
    error instanceof RequestError && error.code === "receivables-control-account"
      ? <a href="?view=receivables" className="inline-flex min-h-11 w-fit items-center underline">Open Receivables</a>
      : null
  } onSubmit={async data => {
    setShowErrors(true);
    if (incomplete || totals.difference !== 0n) return;
    const journalId = id || crypto.randomUUID();
    setId(journalId);
    const location = data.get("location");
    onPendingChange?.(true);
    try {
      await load(openingBalance ? "opening-balance" : "draft", { id: journalId, memo: data.get("memo"), date: data.get("date"), location: location === "all" ? null : location,
        lines: rows.map((row, index) => ({ account: data.get(`account-${row.id}`), amount: amounts[index].signedAmount,
          department: data.get(`department-${row.id}`) === "all" ? null : data.get(`department-${row.id}`) })) });
      await refresh();
      setId("");
      setRows([draftLine(0), draftLine(1)]);
      setNext(2);
      setShowErrors(false);
      setSavedId(journalId);
    } finally {
      onPendingChange?.(false);
    }
  }}>
    {savedId && <div>
      <p role="status" className="text-sm">Draft saved. Ask a reviewer to post it.</p>
      <JournalLink id={savedId}>Open journal</JournalLink>
    </div>}
    <Field id="date" label={openingBalance ? "Opening date" : "Journal date"} type="date" initial={openingBalance ? undefined : today()} />
    <Field id="memo" label="Memo" />
    {locations.length > 0 && <StoreLocationField locations={locations} allLabel="No store location" />}
    <fieldset className="grid gap-3">
      <legend className="mb-2 text-sm font-semibold">Journal lines</legend>
      <p className="text-sm text-muted-foreground">Enter a positive amount in one column per line.{openingBalance && " Use receivables or payables for their control accounts."}</p>
      {rows.map((row, index) => {
        const error = showErrors ? amounts[index].error : undefined;
        const errorId = `journal-line-${row.id}-error`;
        return <div key={row.id} className="grid gap-3 rounded-md border p-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="grid min-w-0 gap-2">
              <Label htmlFor={`account-${row.id}`}>Account {index + 1}</Label>
              <Select name={`account-${row.id}`} required>
                <SelectTrigger id={`account-${row.id}`} className="min-h-11 w-full"><SelectValue placeholder="Choose account" /></SelectTrigger>
                <SelectContent>{accounts.map(account => <SelectItem key={account.code} value={account.code}>{account.code} · {account.name}</SelectItem>)}</SelectContent>
              </Select>
            </div>
            <DepartmentField id={`department-${row.id}`} departments={departments} />
          </div>
          <div className="grid grid-cols-2 gap-3">
            {(["debit", "credit"] as const).map(side => {
              const fieldId = `${side}-${row.id}`;
              return <div key={side} className="grid min-w-0 gap-2">
                <Label htmlFor={fieldId}>{side === "debit" ? "Debit" : "Credit"} {index + 1}</Label>
                <Input id={fieldId} className="min-h-11 tabular-nums" inputMode="decimal" value={row[side]}
                  aria-invalid={error ? true : undefined} aria-describedby={error ? errorId : undefined}
                  onChange={event => {
                    const value = event.target.value;
                    setRows(current => current.map(line => line.id === row.id ? { ...line, [side]: value } : line));
                  }} />
              </div>;
            })}
          </div>
          {error && <p id={errorId} className="text-sm text-destructive">Line {index + 1}. {error}</p>}
          {rows.length > 2 && <Button variant="outline" className="min-h-11 w-fit" type="button"
            aria-label={`Remove line ${index + 1}`} onClick={() => setRows(rows.filter(candidate => candidate.id !== row.id))}>Remove</Button>}
        </div>;
      })}
      {rows.length < 100 && <Button type="button" variant="outline" className="w-fit min-h-11"
        onClick={() => { setRows([...rows, draftLine(next)]); setNext(next + 1); }}>Add line</Button>}
    </fieldset>
    <JournalTotals totals={totals} feedback={feedback} />
    {showErrors && (incomplete || totals.difference !== 0n) && <p role="alert" className="text-sm text-destructive">
      {incomplete ? "Correct the journal lines marked above." : "Debits and credits must balance."}
    </p>}
  </WorkspaceForm>;
}

function AccountSetupHelp() {
  return <Dialog>
    <DialogTrigger asChild>
      <Button variant="outline" className="min-h-11">Missing an account?</Button>
    </DialogTrigger>
    <DialogContent showCloseButton={false}>
      <DialogTitle>Ask your workspace controller</DialogTitle>
      <DialogDescription>
        Send your controller the account name, code, and classification you need. For card sales, specify the clearing,
        fee, or tax account and whether it should be available for bank or card reconciliation. Once the controller adds it
        under New account, you can use it in a journal draft for independent review.
      </DialogDescription>
      <DialogClose asChild>
        <Button type="button" variant="outline" className="min-h-11 w-fit">Close</Button>
      </DialogClose>
    </DialogContent>
  </Dialog>;
}

function OpeningBalanceAction({ accounts, departments, locations, refresh }: DraftFormProps) {
  const [pending, setPending] = useState(false);
  const guardDismissal = (event: { preventDefault: () => void }) => {
    if (pending) event.preventDefault();
  };
  return <Dialog>
    <DialogTrigger asChild>
      <Button className="min-h-11 transition-shadow">Opening balances</Button>
    </DialogTrigger>
    <DialogContent showCloseButton={false} onEscapeKeyDown={guardDismissal} onInteractOutside={guardDismissal}
      className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-2xl">
      <DialogTitle>Draft opening balances</DialogTitle>
      <DialogDescription>Enter balances as of your migration date. They appear in reports after a different reviewer posts the draft.</DialogDescription>
      <DraftForm accounts={accounts.filter(account => !CONTROL_ACCOUNTS.includes(account.code) && !account.unapplied_receipts)}
        departments={departments} locations={locations} refresh={refresh} openingBalance onPendingChange={setPending} />
      <DialogClose asChild>
        <Button type="button" variant="outline" className="min-h-11 w-fit" disabled={pending}>Close</Button>
      </DialogClose>
    </DialogContent>
  </Dialog>;
}

function Reports() {
  const [balances, setBalances] = useState<Balance[]>();
  const [asOf, setAsOf] = useState("");
  const escapeCsv = (value: string) => '"' + value.replaceAll('"', '""') + '"';
  function exportCsv() {
    if (!balances) return;
    const records = [["Account", "Name", "Type", "Balance (USD cents)"], ...balances.map(item => [item.code, spreadsheetText(item.name), item.kind, item.cents])];
    const url = URL.createObjectURL(new Blob([records.map(row => row.map(escapeCsv).join(",")).join("\r\n")], { type: "text/csv" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `ledgerwell-trial-balance-${asOf}.csv`;
    anchor.click();
    URL.revokeObjectURL(url);
  }
  return <div className="grid gap-6">
    <WorkspaceForm label="Run report" onSubmit={async data => {
      const date = String(data.get("as-of"));
      setBalances(await load<Balance[]>("trial-balance?date=" + encodeURIComponent(date)));
      setAsOf(date);
    }}>
      <Field id="as-of" label="As of" type="date" initial={today()} />
    </WorkspaceForm>
    {balances && <section className="grid gap-3" aria-label="Trial balance results">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg">As of {asOf}</h2>
        <Button className="min-h-11" variant="outline" onClick={exportCsv}>Export CSV</Button>
      </div>
      <Table>
        <TableHeader><TableRow><TableHead>Account</TableHead><TableHead className="text-right">Debit</TableHead><TableHead className="text-right">Credit</TableHead></TableRow></TableHeader>
        <TableBody>{balances.map(row => <TableRow key={row.code}>
          <TableCell>{row.code} · {row.name}</TableCell>
          <TableCell className="text-right tabular-nums">{BigInt(row.cents) > 0n ? amount(row.cents) : "—"}</TableCell>
          <TableCell className="text-right tabular-nums">{BigInt(row.cents) < 0n ? amount(row.cents.slice(1)) : "—"}</TableCell>
        </TableRow>)}</TableBody>
      </Table>
    </section>}
  </div>;
}

function Team({ members, departments, refresh }: { members: MemberRow[]; departments: Department[]; refresh: () => Promise<void> }) {
  const [version, setVersion] = useState(0);
  const [inviteNotice, setInviteNotice] = useState("");
  const [memberRole, setMemberRole] = useState("preparer");
  return <div className="grid gap-6">
    <WorkspaceForm key={version} label="Invite member" onSubmit={async data => {
      const { linkSent } = await load<{ linkSent: boolean }>("member", Object.fromEntries(data));
      setInviteNotice(linkSent ? "Invitation sent." : "Invitation saved. Ask the recipient to request a sign-in link.");
      await refresh();
      setMemberRole("preparer");
      setVersion(value => value + 1);
    }}>
      {version > 0 && <p role="status" className="text-sm">{inviteNotice}</p>}
      <Field id="email" label="Team member email" type="email" />
      <div className="grid gap-2">
        <Label htmlFor="role">Role</Label>
        <Select name="role" value={memberRole} onValueChange={setMemberRole} required>
          <SelectTrigger id="role" className="min-h-11 w-full"><SelectValue placeholder="Choose role" /></SelectTrigger>
          <SelectContent><SelectItem value="preparer">Preparer</SelectItem><SelectItem value="reviewer">Reviewer</SelectItem><SelectItem value="department-reader">Department reader</SelectItem></SelectContent>
        </Select>
      </div>
      {memberRole === "department-reader" && <DepartmentField id="department" departments={departments} required />}
    </WorkspaceForm>
    <ul className="divide-y">
      {members.map(row => <li key={row.email} className="flex flex-wrap items-center justify-between gap-3 py-3">
        <div className="min-w-0">
          <p className="break-all font-medium">{row.email}</p>
          <p className="text-sm capitalize text-muted-foreground">{row.role.replace("-"," ")}{row.department ? ` · ${row.department}` : ""} · {row.pending ? "Invitation pending" : row.active ? "Active" : "Disabled"}</p>
        </div>
        {row.role !== "controller" && <WorkspaceForm label={row.pending ? "Cancel invitation" : row.active ? "Disable access" : "Restore access"} variant="outline" onSubmit={async () => {
          if (row.pending) {
            await load("member-invitation-cancel", { email: row.email });
          } else {
            await load("member-access", { email: row.email, active: !row.active });
          }
          await refresh();
        }} />}
      </li>)}
    </ul>
  </div>;
}

function Reversal({ original, refresh }: { original: Journal; refresh: () => Promise<void> }) {
  const [id, setId] = useState("");
  if (!original.posted_at) return null;
  return <WorkspaceForm label="Save reversal draft" onSuccess="Reversal draft saved." onSubmit={async data => {
    const reversalId = id || crypto.randomUUID();
    setId(reversalId);
    await load("reverse", { id: reversalId, source: original.id, date: data.get("reversal-date") });
    await refresh();
  }}>
    <Field id="reversal-date" label="Reversal date" type="date" initial={today()} />
  </WorkspaceForm>;
}

function RejectJournal({ journal, refresh }: { journal: Journal; refresh: () => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const trigger = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<HTMLButtonElement | null>(null);

  return <AlertDialog open={open} onOpenChange={next => {
    if (pending) return;
    setError("");
    setOpen(next);
  }}>
    <AlertDialogTrigger asChild><Button ref={trigger} variant="outline" className="min-h-11">Reject journal</Button></AlertDialogTrigger>
    <AlertDialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto motion-reduce:animate-none"
      onEscapeKeyDown={event => { if (pending) event.preventDefault(); }} onCloseAutoFocus={event => {
      if (returnFocus.current && !trigger.current?.isConnected) {
        event.preventDefault();
        returnFocus.current.focus();
      }
    }}>
      <AlertDialogHeader>
        <AlertDialogTitle>Reject this journal?</AlertDialogTitle>
        <AlertDialogDescription className="wrap-anywhere">
          “{journal.memo}” will stay in the journal history. It can no longer be posted.
        </AlertDialogDescription>
      </AlertDialogHeader>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <AlertDialogFooter>
        <AlertDialogCancel disabled={pending} className="min-h-11">Cancel</AlertDialogCancel>
        <Button type="button" variant="destructive" className="min-h-11" disabled={pending} onClick={async () => {
          setPending(true);
          setError("");
          try {
            await load("reject", { id: journal.id });
            returnFocus.current = trigger.current?.closest(".at-framework")?.querySelector('button[aria-label="Close record"]') ?? null;
            await refresh();
            setOpen(false);
          } catch (cause) {
            setError(cause instanceof Error ? cause.message : "The journal could not be rejected. Try again.");
          } finally {
            setPending(false);
          }
        }}>{pending ? "Rejecting…" : "Confirm rejection"}</Button>
      </AlertDialogFooter>
    </AlertDialogContent>
  </AlertDialog>;
}

export default function Page() {
  const focusWorkspace = useRef(false);
  const [snapshot, setSnapshot] = useState<{ member: Member; accounts: Account[]; journals: Journal[]; team: MemberRow[]; statements: Statement[]; batches: Batch[]; departments: Department[]; locations: StoreLocation[]; suppliers: Supplier[] }>();
  const [linkedJournal, setLinkedJournal] = useState<Journal>();
  const [journalLinkError, setJournalLinkError] = useState("");
  const [ready, setReady] = useState<boolean | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const refreshImportedStatement = useCallback(async (id: string) => {
    const statements = await load<Statement[]>("statements");
    if (!statements.some(statement => statement.id === id)) throw new Error("Imported statement unavailable.");
    setSnapshot(current => current && { ...current, statements });
  }, []);
  const refresh = useCallback(async () => {
    const member = await load<Member>("workspace");
    if (member.role === "department-reader") {
      const departments = member.department_code && member.department_name ? [{ code: member.department_code, name: member.department_name }] : [];
      setSnapshot({ member,accounts:[],journals:[],team:[],statements:[],batches:[],departments,locations:[],suppliers:[] });
      return;
    }
    const [accounts, journals, team, statements, batches, departments, locations, suppliers] = await Promise.all([
      load<Account[]>("accounts"), load<Journal[]>("journals"),
      member.role === "controller" ? load<MemberRow[]>("team") : Promise.resolve([]),
      load<Statement[]>("statements"),
      load<Batch[]>("journal-batches"),
      load<Department[]>("departments"),
      load<StoreLocation[]>("store-locations"),
      load<Supplier[]>("suppliers"),
    ]);
    setSnapshot({ member, accounts, journals, team, statements, batches, departments, locations, suppliers });
  }, []);
  useEffect(() => {
    load<{ setupRequired: boolean }>("setup-status").then(value => setReady(value.setupRequired)).catch(() => setReady(false));
    Promise.resolve().then(refresh).catch((cause: RequestError) => { if (cause.status !== 401) setError(cause.message); }).finally(() => setLoading(false));
  }, [refresh]);
  useEffect(() => {
    let request = 0;
    const readLinkedJournal = () => {
      const current = ++request;
      setJournalLinkError("");
      const hash = window.location.hash;
      const id = /^#journals\/([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/.exec(hash)?.[1];
      if (!snapshot || snapshot.member.role === "department-reader" || !id) {
        setLinkedJournal(undefined);
        return;
      }
      setLinkedJournal(previous => previous?.id === id ? previous : undefined);
      void load<Journal>("journal?id=" + id).then(journal => {
        if (active && current === request && window.location.hash === hash) setLinkedJournal(journal);
      }).catch((cause: Error) => {
        if (active && current === request && window.location.hash === hash) {
          setLinkedJournal(undefined);
          setJournalLinkError(cause.message);
        }
      });
    };
    let active = true;
    readLinkedJournal();
    window.addEventListener("hashchange", readLinkedJournal);
    return () => {
      active = false;
      window.removeEventListener("hashchange", readLinkedJournal);
    };
  }, [snapshot]);
  const workspaceOpen = Boolean(snapshot);
  useEffect(() => {
    if (!workspaceOpen || !focusWorkspace.current) return;
    focusWorkspace.current = false;
    const title = document.querySelector<HTMLElement>("main h1");
    title?.setAttribute("tabindex", "-1");
    title?.focus();
  }, [workspaceOpen]);
  if (!snapshot) return <>
    {loading ? <main className="grid min-h-svh place-items-center"><p role="status">Opening Neander Accounting…</p></main> : <Entry ready={ready} load={load} onSignedIn={async () => {
      focusWorkspace.current = true;
      await refresh();
    }} />}
    {error && <p className="fixed bottom-4 left-4 right-4 rounded-md border bg-background p-3 text-sm" role="alert">{error}</p>}
  </>;
  const { member, accounts, journals, team, statements, batches, departments, locations, suppliers } = snapshot;
  const view = new URLSearchParams(window.location.search).get("view");
  const initialPage = view === "receivables" ? "page:receivables" : view === "new-invoice" ? "page:new-invoice" : "object:journals";
  const accountPage = { id: "account", label: "Your account", title: "Your account", icon: "settings" as const,
    content: <WorkspaceForm label="Sign out" onSubmit={async () => {
      await load("sign-out", {});
      setError("");
      setReady(false);
      setLinkedJournal(undefined);
      setSnapshot(undefined);
    }}><p className="text-sm">{member.email} · {member.role.replace("-"," ")}</p></WorkspaceForm>,
  };
  if (member.role === "department-reader") {
    const reader: AttioFrameworkModel = {
      workspace: member.name, initials: member.name.trim()[0].toUpperCase(), objects: [],
      pages: [{ id: "department-report", label: "Department report", title: "Department profit and loss", icon: "chart",
        content: <Statements load={load} money={amount} departments={departments} selectedDepartment={member.department_code ?? undefined} /> },
        accountPage],
    };
    return <AttioFramework model={reader} initialPage="page:department-report" />;
  }
  const canClose = member.role === "controller";
  const visibleJournals = !linkedJournal ? journals : journals.some(journal => journal.id === linkedJournal.id)
    ? journals.map(journal => journal.id === linkedJournal.id ? linkedJournal : journal)
    : [...journals, linkedJournal];
  const records: FrameworkRecord[] = visibleJournals.map(entry => {
    const pending = !entry.rejected_at && !entry.posted_at;
    const status = entry.rejected_at ? "Rejected" : entry.posted_at ? "Posted" : "Pending review";
    const canReview = pending && (member.role === "reviewer" || member.role === "controller") && member.uid !== entry.created_by;
    const batchAllocation = (entry.allocations?.length ?? 0) > 1;
    const canReject = canReview && (entry.standalone || entry.receipt_journal || batchAllocation) && (!member.locked_through || entry.book_date > member.locked_through);
    const totals = journalTotals(entry.lines.map(line => BigInt(line.cents)));
    const debit = amount(String(totals.debit));
    const credit = amount(String(totals.credit));
    const location = locations.find(location => location.id === entry.location);
    return {
      id: entry.id, name: entry.memo, fields: { date: entry.book_date, status, debit, credit },
      recordPage: {
        properties: [
          { label: "Journal date", icon: "clock", value: entry.book_date },
          { label: "Status", icon: "check", value: status },
          ...(entry.receipt_reviewer ? [{ label: "Reviewed by", icon: "check" as const, value: entry.receipt_reviewer }] : []),
        ],
        highlights: [
          { label: "Status", icon: "check", value: status },
          ...(entry.opening_balance ? [
            { label: "Journal type", icon: "note" as const, value: "Opening balance" },
            { label: "Journal date", icon: "clock" as const, value: entry.book_date },
          ] : []),
        ],
        tabs: [{ id: "overview", label: "Journal", icon: "note" }],
        primaryAction: canReview && !entry.batch_id ?
          { id: "post", label: "Post journal", icon: "check" } : undefined,
        sections: [
          ...(pending ? [{ id: "posting", title: "Posting", content: <p className="text-sm text-muted-foreground">
            {entry.batch_id ? "This draft is pending review. A separate reviewer must post the journal batch." :
              canReview ? "Review the draft below, then choose Post journal." :
                "This draft is pending review. Ask a separate reviewer to open this journal and choose Post journal."}
          </p> }] : []),
          ...(canReject ? [{ id: "review", title: "Journal review", content: <RejectJournal key={entry.id} journal={entry} refresh={refresh} /> }] : []),
          ...(entry.receipt_allocation ? [{ id: "receipt-allocation", title: "Allocation sources", content:
            <ul className="grid divide-y">
              <li><JournalLink id={entry.receipt_allocation.receipt}>Receipt {entry.receipt_allocation.receiptReference}</JournalLink></li>
              <li><JournalLink id={entry.receipt_allocation.invoice}>Invoice {entry.receipt_allocation.invoiceReference}</JournalLink></li>
            </ul>,
          }] : []),
          ...(entry.allocations?.length ? [{ id: "allocations", title: batchAllocation ? "ACH allocations" : "Invoice", content:
            <ul className="grid divide-y">{entry.allocations.map(item => <li key={item.id}
              className="flex flex-wrap items-center justify-between gap-2 py-1">
              <JournalLink id={item.id}>{item.reference}</JournalLink>
              <span className="whitespace-nowrap tabular-nums">{amount(item.cents)}</span>
            </li>)}</ul>,
          }] : []),
          { id: "lines", title: "Journal lines", content: entry.lines.length === 0
            ? <p className="text-sm text-muted-foreground">No ledger lines are recorded for this journal.</p>
            : <div className="grid min-w-0 gap-3">
            {location && <dl className="flex flex-wrap gap-x-2 text-sm">
              <dt className="text-muted-foreground">Store location</dt><dd className="min-w-0 wrap-anywhere">{location.name}</dd>
            </dl>}
            <Table>
              <TableHeader><TableRow>
                <TableHead>Account</TableHead><TableHead>Department</TableHead>
                <TableHead className="text-right">Debit</TableHead><TableHead className="text-right">Credit</TableHead>
              </TableRow></TableHeader>
              <TableBody>{entry.lines.map((line, index) => {
                const cents = BigInt(line.cents);
                return <TableRow key={index}>
                  <TableCell className="whitespace-normal wrap-anywhere">{accounts.find(account => account.code === line.account)?.name ?? line.account}</TableCell>
                  <TableCell className="whitespace-normal wrap-anywhere">{departmentLabel(line.department, departments)}</TableCell>
                  <TableCell className="text-right tabular-nums">{cents > 0n ? amount(line.cents) : "—"}</TableCell>
                  <TableCell className="text-right tabular-nums">{cents < 0n ? amount(String(-cents)) : "—"}</TableCell>
                </TableRow>;
              })}</TableBody>
            </Table>
            <JournalTotals totals={totals} />
          </div> }, { id: "attachments", title: "Supporting files", content: <Attachments journal={entry.id} load={load}
          allowUpload={pending && (member.uid === entry.created_by || member.role === "controller")} /> },
        ...(entry.is_invoice ? [{
          id: "invoice", title: "Invoice corrections", content: <div className="grid gap-2">
            <p className="text-sm">{entry.posted_at
              ? postedInvoiceGuidance(entry.tax_bearing)
              : "The person who created this invoice can edit the draft in Receivables while its period is open."}</p>
            <a href="?view=receivables" className="inline-flex min-h-11 w-fit items-center underline">Open Receivables</a>
          </div>,
        }] : entry.posted_at && !entry.receipt_journal && hasReversibleLines(entry.lines) ? [{ id: "reverse", title: "Reverse journal", content: <Reversal original={entry} refresh={refresh} /> }] : [])],
      },
    };
  });
  const model: AttioFrameworkModel = {
    workspace: member.name,
    initials: member.name.split(/\s+/).slice(0, 2).map(word => word[0]).join("").toUpperCase(),
    showHome: false,
    objects: [{
      id: "journals", label: "Journals", singular: "journal", icon: "note", selectable: false, customColumns: false,
      columns: [
        { key: "date", label: "Date", kind: "date", sortable: true, width: 155 },
        { key: "status", label: "Status", sortable: true, width: 120 },
        { key: "debit", label: "Total debits", align: "right", width: 155 },
        { key: "credit", label: "Total credits", align: "right", width: 155 },
      ],
      records, views: ["table"], emptyState: { title: "No journals", description: "Create a draft to start recording transactions." },
    }, {
      id: "accounts", label: "Chart of accounts", singular: "account", icon: "company", selectable: false, customColumns: false,
      columns: [{ key: "code", label: "Code", width: 100, sortable: true }, { key: "kind", label: "Type", width: 200, sortable: true }],
      records: accounts.map(account => ({ id: account.code, name: account.name, fields: { code: account.code, kind: account.kind } })),
      groupBy: row => ACCOUNT_CLASSIFICATIONS[row.kind as Account["kind"]],
      primaryAction: canClose ? <OpeningBalanceAction accounts={accounts} departments={departments} locations={locations} refresh={refresh} /> : <AccountSetupHelp />,
    }, {
      id: "statements", label: "Bank statements", singular: "statement", icon: "company", selectable: false, customColumns: false,
      columns: [
        { key: "start", label: "From", kind: "date", width: 135 },
        { key: "end", label: "To", kind: "date", width: 135 },
        { key: "unmatched", label: "Unmatched", kind: "number", width: 130 },
        { key: "status", label: "Status", width: 140 },
      ],
      records: statements.map(statement => ({
        id: statement.id, name: `${statement.name} · ${statement.starts_on} to ${statement.ends_on}`,
        fields: { start: statement.starts_on, end: statement.ends_on, unmatched: statement.voided_at ? "—" : String(statement.unmatched),
          status: statement.voided_at ? "Voided" : statement.reconciled_at ? "Reconciled" : "Open" },
        recordPage: {
          tabs: [{ id: "overview", label: "Transactions", icon: "note" }],
          sections: [{ id: "reconcile", title: "Statement reconciliation", content: <StatementPanel key={statement.id}
            statement={statement} canReadReport={member.role !== "preparer"} canReview={member.role !== "preparer" && member.uid !== statement.imported_by}
            load={load} money={amount} refresh={refresh} /> }],
        },
      })),
      emptyState: { title: "No bank statements", description: "Import a bank or card statement to start reconciliation." },
    }, {
      id: "batches", label: "Journal batches", singular: "batch", icon: "folder", selectable: false, customColumns: false,
      columns: [
        { key: "start", label: "First journal", kind: "date", width: 135 },
        { key: "end", label: "Last journal", kind: "date", width: 135 },
        { key: "count", label: "Journals", kind: "number", width: 120 },
        { key: "status", label: "Status", width: 140 },
      ],
      records: batches.map(batch => ({
        id: batch.id, name: batch.source,
        fields: { start: batch.first_date, end: batch.last_date, count: String(batch.journals), status: batch.posted_at ? "Posted" : "Draft" },
        recordPage: {
          tabs: [{ id: "overview", label: "Batch journals", icon: "note" }],
          sections: [{ id: "journals", title: "Journals in this batch", content: <BatchDetail key={batch.id}
            batch={batch} departments={departments} canPost={member.role !== "preparer" && member.uid !== batch.created_by}
            load={load} money={amount} refresh={refresh} /> }],
        },
      })),
      emptyState: { title: "No journal batches", description: "Import a balanced CSV from your accounting source." },
    }],
    pages: [
      { id: "draft", label: "New journal", title: "New journal", icon: "plus", content: <DraftForm accounts={accounts} departments={departments} locations={locations} refresh={refresh} /> },
      { id: "trial", label: "Trial balance", title: "Trial balance", icon: "chart", content: <Reports /> },
      { id: "financial", label: "Financial statements", title: "Financial statements", icon: "chart",
        content: <Statements load={load} money={amount} departments={departments} locations={locations} /> },
      { id: "import-journals", label: "Import journal CSV", title: "Import journal CSV", icon: "download",
        content: <BatchImport load={load} refresh={refresh} /> },
      { id: "import-statement", label: "Import bank CSV", title: "Import bank CSV", icon: "download",
        content: <ImportStatementForm accounts={accounts.filter(account => account.bank_account)} load={load}
          refreshStatement={refreshImportedStatement} money={amount} /> },
      { id: "receivables", label: "Receivables", title: "Receivables aging", icon: "chart",
        content: <div className="grid min-w-0 gap-6">
          <InvoiceDrafts accounts={accounts} departments={departments} load={load} refresh={refresh} />
          <Aging kind="receivable" accounts={accounts} departments={departments} load={load} refresh={refresh} money={amount} />
        </div> },
      { id: "payables", label: "Payables", title: "Payables aging", icon: "chart",
        content: <Aging kind="payable" accounts={accounts} departments={departments} load={load} refresh={refresh} money={amount} /> },
      { id: "new-invoice", label: "New invoice", title: "New invoice", icon: "plus",
        content: <InvoiceEntry accounts={accounts} departments={departments} load={load} refresh={refresh} /> },
      { id: "new-bill", label: "New bill", title: "New bill", icon: "plus",
        content: <BillEntry accounts={accounts} departments={departments} suppliers={suppliers} load={load} refresh={refresh} /> },
      ...(member.role !== "preparer" ? [{ id: "tax", label: "US tax handoff", title: "US tax handoff", icon: "folder" as const,
        content: <TaxHandoff load={load} money={amount} /> }] : []),
      ...(canClose ? [
        { id: "department", label: "New department", title: "New department", icon: "plus" as const,
          content: <AddDepartment create={async data => { await load("department", data); await refresh(); }} /> },
        { id: "store-location", label: "New store location", title: "New store location", icon: "plus" as const,
          content: <AddStoreLocation create={async data => { await load("store-location", data); await refresh(); }} /> },
        { id: "new-account", label: "New account", title: "New account", icon: "plus" as const,
          content: <AccountForm create={async data => { await load("account", data); await refresh(); }} /> },
        { id: "close", label: "Period close", title: "Period close", icon: "clock" as const, content: <WorkspaceForm label="Lock period" onSuccess="Period locked." onSubmit={async data => {
          await load("lock", { date: data.get("lock-date") });
          await refresh();
        }}>
          <p className="text-sm text-muted-foreground">{member.locked_through ? `Books are locked through ${member.locked_through}.` : "No periods are locked."} Closing prevents additional postings dated on or before the selected date.</p>
          <Field id="lock-date" label="Lock through" type="date" />
        </WorkspaceForm> },
        { id: "bank-rules", label: "Bank Rules", title: "Bank Rules", icon: "company" as const,
          content: <BankRules accounts={accounts.filter(account => account.bank_account)} load={load} /> },
        { id: "team", label: "Team", title: "Team", icon: "people" as const, content: <Team members={team} departments={departments} refresh={refresh} /> },
      ] : []),
      accountPage,
    ],
  };
  return <>
    <AttioFramework model={model} initialPage={initialPage} actions={{
      recordAction: async (object, id, action) => {
        if (object !== "journals" || action !== "custom:post") return false;
        const journal = visibleJournals.find(entry => entry.id === id);
        await load("post", journal?.is_invoice ? { id, revision: journal.revision } : { id });
        await refresh();
        return true;
      },
    }} />
    {journalLinkError && <p className="fixed bottom-4 left-4 right-4 z-50 rounded-md border bg-background p-3 text-sm" role="alert">{journalLinkError}</p>}
  </>;
}
