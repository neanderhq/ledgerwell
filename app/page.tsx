"use client";

import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { BookOpen } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { AttioFramework, type AttioFrameworkModel, type FrameworkRecord } from "@/src/neander-design-pack/attio/2.0.0/AttioFramework";

type Account = { code: string; name: string; kind: string };
type Line = { account: string; cents: string };
type Journal = { id: string; book_date: string; memo: string; created_by: string; posted_at: string | null; lines: Line[] };
type Member = { name: string; uid: string; email: string; role: "controller" | "reviewer" | "preparer"; locked_through: string | null };
type MemberRow = Pick<Member, "email" | "role">;
type Balance = Account & { cents: string };
type Submit = (data: FormData) => Promise<void>;

const today = () => new Date().toISOString().slice(0, 10);

class RequestError extends Error {
  constructor(public status: number, message: string) {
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
  if (!result.ok) throw new RequestError(result.status, value.message);
  return value;
}

function amount(value: string) {
  const cents = BigInt(value);
  const absolute = cents < 0n ? -cents : cents;
  return (cents < 0n ? "−" : "") + "$" + (absolute / 100n).toLocaleString("en-US") + "." + String(absolute % 100n).padStart(2, "0");
}

function Field({ id, label, type = "text", initial, autoComplete, hint }: {
  id: string; label: string; type?: string; initial?: string; autoComplete?: string; hint?: string;
}) {
  return <div className="grid gap-2">
    <Label htmlFor={id}>{label}</Label>
    <Input className="min-h-11" id={id} name={id} type={type} required defaultValue={initial} autoComplete={autoComplete}
      aria-describedby={hint ? id + "-hint" : undefined} />
    {hint && <p id={id + "-hint"} className="text-sm text-muted-foreground">{hint}</p>}
  </div>;
}

function WorkspaceForm({ children, label, onSubmit, onSuccess }: {
  children: ReactNode; label: string; onSubmit: Submit; onSuccess?: string;
}) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ error: boolean; text: string }>();
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const data = new FormData(event.currentTarget);
    setBusy(true);
    setNotice(undefined);
    try {
      await onSubmit(data);
      if (onSuccess) setNotice({ error: false, text: onSuccess });
    } catch (error) {
      setNotice({ error: true, text: error instanceof Error ? error.message : "Try again." });
    } finally {
      setBusy(false);
    }
  }
  return <form className="grid w-full max-w-2xl gap-5" onSubmit={submit}>
    {children}
    {notice && <p role={notice.error ? "alert" : "status"} className={notice.error ? "text-sm text-destructive" : "text-sm"}>{notice.text}</p>}
    <Button className="w-fit min-h-11" type="submit" disabled={busy}>{busy ? "Working…" : label}</Button>
  </form>;
}

function Entry({ ready, onSignedIn }: { ready: boolean | null; onSignedIn: () => Promise<void> }) {
  const [setupMode, setSetupMode] = useState(false);
  return <main className="grid min-h-svh place-items-center bg-muted/40 p-4 sm:p-8">
    <section className="w-full max-w-md rounded-xl border bg-card p-6 shadow-sm sm:p-9">
      <div className="mb-6 flex items-center gap-2 text-sm font-semibold"><BookOpen size={18} aria-hidden /> Ledgerwell</div>
      <h1 className="mb-2 text-3xl">{setupMode ? "Set up your workspace" : "Sign in"}</h1>
      <p className="mb-7 text-sm text-muted-foreground">{setupMode ? "Create the controller account for this workspace." : "Access your accounting workspace."}</p>
      <WorkspaceForm key={String(setupMode)} label={setupMode ? "Create workspace" : "Sign in"} onSubmit={async data => {
        const input = Object.fromEntries(data);
        if (setupMode) await load("setup", input);
        await load("sign-in", { email: input.email, password: input.password });
        await onSignedIn();
      }}>
        {setupMode && <>
          <Field id="name" label="Workspace name" autoComplete="organization" />
          <Field id="key" label="Setup key" type="password" autoComplete="off" />
        </>}
        <Field id="email" label="Email" type="email" autoComplete="username" />
        <Field id="password" label="Password" type="password" autoComplete={setupMode ? "new-password" : "current-password"} />
      </WorkspaceForm>
      {ready && <Button className="mt-4 min-h-11" variant="outline" onClick={() => setSetupMode(!setupMode)}>
        {setupMode ? "Back to sign in" : "Set up workspace"}
      </Button>}
    </section>
  </main>;
}

function DraftForm({ accounts, refresh }: { accounts: Account[]; refresh: () => Promise<void> }) {
  const [rows, setRows] = useState([0, 1]);
  const [next, setNext] = useState(2);
  const [version, setVersion] = useState(0);
  const [id, setId] = useState("");
  return <WorkspaceForm key={version} label="Save draft" onSubmit={async data => {
    const journalId = id || crypto.randomUUID();
    setId(journalId);
    await load("draft", { id: journalId, memo: data.get("memo"), date: data.get("date"),
      lines: rows.map(row => ({ account: data.get(`account-${row}`), amount: data.get(`amount-${row}`) })) });
    await refresh();
    setId("");
    setRows([0, 1]);
    setNext(2);
    setVersion(value => value + 1);
  }}>
    {version > 0 && <p role="status" className="text-sm">Draft saved. Ask a reviewer to post it.</p>}
    <Field id="date" label="Journal date" type="date" initial={today()} />
    <Field id="memo" label="Memo" />
    <fieldset className="grid gap-3">
      <legend className="mb-2 text-sm font-semibold">Journal lines</legend>
      <p className="text-sm text-muted-foreground">Enter debits as positive amounts and credits as negative amounts.</p>
      {rows.map((row, index) => <div key={row} className="grid gap-3 rounded-md border p-3 sm:grid-cols-[2fr_1fr_auto] sm:items-end">
        <div className="grid gap-2">
          <Label htmlFor={`account-${row}`}>Account {index + 1}</Label>
          <Select name={`account-${row}`} required>
            <SelectTrigger id={`account-${row}`} className="min-h-11 w-full"><SelectValue placeholder="Choose account" /></SelectTrigger>
            <SelectContent>{accounts.map(account => <SelectItem key={account.code} value={account.code}>{account.code} · {account.name}</SelectItem>)}</SelectContent>
          </Select>
        </div>
        <Field id={`amount-${row}`} label={`Amount ${index + 1}`} />
        {rows.length > 2 && <Button variant="outline" className="min-h-11" type="button"
          aria-label={`Remove line ${index + 1}`} onClick={() => setRows(rows.filter(candidate => row !== candidate))}>Remove</Button>}
      </div>)}
      {rows.length < 100 && <Button type="button" variant="outline" className="w-fit min-h-11"
        onClick={() => { setRows([...rows, next]); setNext(next + 1); }}>Add line</Button>}
    </fieldset>
  </WorkspaceForm>;
}

function Reports() {
  const [balances, setBalances] = useState<Balance[]>();
  const [asOf, setAsOf] = useState("");
  const escapeCsv = (value: string) => '"' + value.replaceAll('"', '""') + '"';
  function exportCsv() {
    if (!balances) return;
    const records = [["Account", "Name", "Type", "Balance (USD cents)"], ...balances.map(item => [item.code, item.name, item.kind, item.cents])];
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

function Team({ members, refresh }: { members: MemberRow[]; refresh: () => Promise<void> }) {
  const [version, setVersion] = useState(0);
  return <div className="grid gap-6">
    <WorkspaceForm key={version} label="Add member" onSubmit={async data => {
      await load("member", Object.fromEntries(data));
      await refresh();
      setVersion(value => value + 1);
    }}>
      {version > 0 && <p role="status" className="text-sm">Team member added.</p>}
      <Field id="email" label="Team member email" type="email" />
      <Field id="password" label="Initial password" type="password" autoComplete="new-password" hint="Use at least 12 characters. Share it securely with this team member." />
      <div className="grid gap-2">
        <Label htmlFor="role">Role</Label>
        <Select name="role" required>
          <SelectTrigger id="role" className="min-h-11 w-full"><SelectValue placeholder="Choose role" /></SelectTrigger>
          <SelectContent><SelectItem value="preparer">Preparer</SelectItem><SelectItem value="reviewer">Reviewer</SelectItem></SelectContent>
        </Select>
      </div>
    </WorkspaceForm>
    <Table><TableHeader><TableRow><TableHead>Email</TableHead><TableHead>Role</TableHead></TableRow></TableHeader>
      <TableBody>{members.map(row => <TableRow key={row.email}><TableCell>{row.email}</TableCell><TableCell className="capitalize">{row.role}</TableCell></TableRow>)}</TableBody>
    </Table>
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

export default function Page() {
  const [snapshot, setSnapshot] = useState<{ member: Member; accounts: Account[]; journals: Journal[]; team: MemberRow[] }>();
  const [ready, setReady] = useState<boolean | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const refresh = useCallback(async () => {
    const member = await load<Member>("workspace");
    const [accounts, journals, team] = await Promise.all([
      load<Account[]>("accounts"), load<Journal[]>("journals"),
      member.role === "controller" ? load<MemberRow[]>("team") : Promise.resolve([]),
    ]);
    setSnapshot({ member, accounts, journals, team });
  }, []);
  useEffect(() => {
    load<{ setupRequired: boolean }>("setup-status").then(value => setReady(value.setupRequired)).catch(() => setReady(false));
    Promise.resolve().then(refresh).catch((cause: RequestError) => { if (cause.status !== 401) setError(cause.message); }).finally(() => setLoading(false));
  }, [refresh]);
  if (!snapshot) return <>
    {loading ? <main className="grid min-h-svh place-items-center"><p role="status">Opening Ledgerwell…</p></main> : <Entry ready={ready} onSignedIn={refresh} />}
    {error && <p className="fixed bottom-4 left-4 right-4 rounded-md border bg-background p-3 text-sm" role="alert">{error}</p>}
  </>;
  const { member, accounts, journals, team } = snapshot;
  const canClose = member.role === "controller";
  const records: FrameworkRecord[] = journals.map(entry => {
    const status = entry.posted_at ? "Posted" : "Draft";
    const debit = amount(String(entry.lines.reduce((total, line) => total + (BigInt(line.cents) > 0n ? BigInt(line.cents) : 0n), 0n)));
    return {
      id: entry.id, name: entry.memo, fields: { date: entry.book_date, status, debit },
      recordPage: {
        properties: [{ label: "Journal date", icon: "clock", value: entry.book_date }, { label: "Status", icon: "check", value: status }],
        tabs: [{ id: "overview", label: "Journal", icon: "note" }],
        primaryAction: !entry.posted_at && member.role !== "preparer" && member.uid !== entry.created_by ?
          { id: "post", label: "Post journal", icon: "check" } : undefined,
        sections: [{ id: "lines", title: "Journal lines", content: <Table>
          <TableHeader><TableRow><TableHead>Account</TableHead><TableHead className="text-right">Amount</TableHead></TableRow></TableHeader>
          <TableBody>{entry.lines.map((line, index) => <TableRow key={index}>
            <TableCell>{accounts.find(account => account.code === line.account)?.name ?? line.account}</TableCell>
            <TableCell className="text-right tabular-nums">{amount(line.cents)}</TableCell>
          </TableRow>)}</TableBody>
        </Table> }, ...(entry.posted_at ? [{ id: "reverse", title: "Reverse journal", content: <Reversal original={entry} refresh={refresh} /> }] : [])],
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
      ],
      records, views: ["table"], emptyState: { title: "No journals", description: "Create a draft to start recording transactions." },
    }, {
      id: "accounts", label: "Chart of accounts", singular: "account", icon: "company", selectable: false, customColumns: false,
      columns: [{ key: "code", label: "Code", width: 100, sortable: true }, { key: "kind", label: "Type", width: 200, sortable: true }],
      records: accounts.map(account => ({ id: account.code, name: account.name, fields: { code: account.code, kind: account.kind } })),
    }],
    pages: [
      { id: "draft", label: "New journal", title: "New journal", icon: "plus", content: <DraftForm accounts={accounts} refresh={refresh} /> },
      { id: "trial", label: "Trial balance", title: "Trial balance", icon: "chart", content: <Reports /> },
      ...(canClose ? [
        { id: "close", label: "Period close", title: "Period close", icon: "clock" as const, content: <WorkspaceForm label="Lock period" onSuccess="Period locked." onSubmit={async data => {
          await load("lock", { date: data.get("lock-date") });
          await refresh();
        }}>
          <p className="text-sm text-muted-foreground">{member.locked_through ? `Books are locked through ${member.locked_through}.` : "No periods are locked."} Closing prevents additional postings dated on or before the selected date.</p>
          <Field id="lock-date" label="Lock through" type="date" />
        </WorkspaceForm> },
        { id: "team", label: "Team", title: "Team", icon: "people" as const, content: <Team members={team} refresh={refresh} /> },
      ] : []),
      { id: "account", label: "Your account", title: "Your account", icon: "settings", content: <WorkspaceForm label="Sign out" onSubmit={async () => {
        await load("sign-out", {});
        setError("");
        setReady(false);
        setSnapshot(undefined);
      }}><p className="text-sm">{member.email} · {member.role}</p></WorkspaceForm> },
    ],
  };
  return <AttioFramework model={model} initialPage="object:journals" actions={{
    recordAction: async (object, id, action) => {
      if (object !== "journals" || action !== "custom:post") return false;
      await load("post", { id });
      await refresh();
      return true;
    },
  }} />;
}
