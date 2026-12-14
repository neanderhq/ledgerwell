"use client";

import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Field, WorkspaceForm } from "./forms";

type Load = <T>(action: string, body?: Record<string, unknown>) => Promise<T>;
type Account = { code: string; name: string };
type Candidate = { id: string; memo: string; book_date: string; line_no: number };
type BankLine = {
  reference: string; bank_date: string; description: string; amount_cents: string;
  journal_id: string | null; memo: string | null;
};
type StatementDetails = { lines: BankLine[]; matchRevision: number };
export type Statement = {
  id: string; name: string; starts_on: string; ends_on: string; unmatched: number;
  opening_cents: string; closing_cents: string; imported_by: string; reconciled_at: string | null;
};

export function ImportStatementForm({ accounts, load, refresh }: { accounts: Account[]; load: Load; refresh: () => Promise<void> }) {
  const [id, setId] = useState("");
  return <WorkspaceForm label="Import statement" onSuccess="Statement imported. Open Bank statements to match its transactions." onSubmit={async data => {
    const file = data.get("statement-file");
    if (!(file instanceof File) || file.size < 1 || file.size > 240000) throw new Error("Choose a CSV file up to 240 KB.");
    const nextId = id || crypto.randomUUID();
    setId(nextId);
    await load("bank-import", {
      id: nextId, account: data.get("bank-account"), start: data.get("statement-start"), end: data.get("statement-end"),
      opening: data.get("opening"), closing: data.get("closing"), csv: await file.text(),
    });
    setId("");
    await refresh();
  }}>
    <div className="grid gap-2">
      <Label htmlFor="bank-account">Bank or card account</Label>
      <Select name="bank-account" required>
        <SelectTrigger id="bank-account" className="min-h-11 w-full"><SelectValue placeholder="Choose account" /></SelectTrigger>
        <SelectContent>{accounts.map(account => <SelectItem key={account.code} value={account.code}>{account.name}</SelectItem>)}</SelectContent>
      </Select>
    </div>
    <div className="grid gap-4 sm:grid-cols-2">
      <Field id="statement-start" label="Opening date" type="date" />
      <Field id="statement-end" label="Closing date" type="date" />
      <Field id="opening" label="Opening balance" />
      <Field id="closing" label="Closing balance" />
    </div>
    <div className="grid gap-2">
      <Label htmlFor="statement-file">Bank CSV</Label>
      <Input id="statement-file" name="statement-file" type="file" accept=".csv,text/csv" required className="min-h-11" aria-describedby="statement-format" />
      <p id="statement-format" className="text-sm text-muted-foreground">
        Use reference, date, description and amount columns in that order. Use YYYY-MM-DD dates and signed amounts from the ledger account’s perspective.
      </p>
    </div>
  </WorkspaceForm>;
}

export function StatementPanel({ statement, load, money, refresh, canReview }: {
  statement: Statement; load: Load; money: (value: string) => string; refresh: () => Promise<void>; canReview: boolean;
}) {
  const [details, setDetails] = useState<StatementDetails>();
  const lines = details?.lines;
  const [reviewLine, setReviewLine] = useState<string | null>(null);
  const [page, setPage] = useState(0);
  const [error, setError] = useState("");
  const [options, setOptions] = useState<Candidate[]>();
  const query = "id=" + encodeURIComponent(statement.id);
  const read = useCallback(async () => setDetails(await load<StatementDetails>("statement?" + query)), [load, query]);
  useEffect(() => { Promise.resolve().then(read).catch(reason => setError(reason.message)); }, [read]);
  async function select(line: BankLine) {
    setOptions(undefined);
    setReviewLine(line.reference);
    try {
      setOptions(await load<Candidate[]>("bank-candidates?" + query + "&reference=" + encodeURIComponent(line.reference)));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not load matching journal lines.");
    }
  }
  const start = page * 25;
  return <div className="grid gap-5">
    <p className="text-sm text-muted-foreground">{statement.starts_on} to {statement.ends_on} · {statement.reconciled_at ? "Reconciled" : "Open statement"}</p>
    <dl className="grid gap-2 sm:grid-cols-3">
      <div><dt className="text-sm text-muted-foreground">Opening balance</dt><dd>{money(statement.opening_cents)}</dd></div>
      <div><dt className="text-sm text-muted-foreground">Closing balance</dt><dd>{money(statement.closing_cents)}</dd></div>
      <div><dt className="text-sm text-muted-foreground">Unmatched</dt><dd>{statement.unmatched}</dd></div>
    </dl>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {!lines && !error && <p role="status" className="text-sm">Loading statement transactions…</p>}
    <ul className="grid divide-y">
      {lines?.slice(start, start + 25).map(line => <li key={line.reference} className="grid gap-3 py-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div><p className="font-medium">{line.description}</p><p className="text-sm text-muted-foreground">{line.bank_date} · {money(line.amount_cents)}</p></div>
          {line.journal_id ? <p className="text-sm">Matched · {line.memo}</p> :
            <Button type="button" variant="outline" className="min-h-11" onClick={() => void select(line)} disabled={Boolean(statement.reconciled_at)}>Find match</Button>}
        </div>
        {!statement.reconciled_at && line.journal_id && <WorkspaceForm label="Clear match" onSubmit={async () => {
          await load("bank-match", { id: statement.id, reference: line.reference, journal: null });
          await Promise.all([read(), refresh()]);
        }} />}
        {!line.journal_id && reviewLine === line.reference && options && (options.length ? <WorkspaceForm label="Match transaction" onSubmit={async data => {
          const choice = options.find(option => `${option.id}:${option.line_no}` === data.get("match-choice"));
          if (!choice) throw new Error("Select a posted journal line.");
          await load("bank-match", { id: statement.id, reference: line.reference, journal: choice.id, line: choice.line_no });
          setReviewLine(null);
          await Promise.all([read(), refresh()]);
        }}>
          <div className="grid gap-2">
            <Label htmlFor="match-choice">Posted journal line</Label>
            <Select name="match-choice" required>
              <SelectTrigger id="match-choice" className="min-h-11 w-full"><SelectValue placeholder="Choose journal line" /></SelectTrigger>
              <SelectContent>{options.map(option => <SelectItem key={`${option.id}:${option.line_no}`} value={`${option.id}:${option.line_no}`}>{option.book_date} · {option.memo}</SelectItem>)}</SelectContent>
            </Select>
          </div>
        </WorkspaceForm> : <p className="text-sm text-muted-foreground">No available posted lines have this amount.</p>)}
      </li>)}
    </ul>
    {lines && lines.length > 25 && <div className="flex items-center gap-3">
      <Button type="button" variant="outline" className="min-h-11" onClick={() => setPage(page - 1)} disabled={page === 0}>Previous</Button>
      <span className="text-sm">Page {page + 1}</span>
      <Button type="button" variant="outline" className="min-h-11" onClick={() => setPage(page + 1)} disabled={start + 25 >= lines.length}>Next</Button>
    </div>}
    {canReview && !statement.reconciled_at && details && <WorkspaceForm label="Reconcile statement" onSuccess="Statement reconciled." onSubmit={async () => {
      await load("bank-reconcile", { id: statement.id, matchRevision: details.matchRevision });
      await refresh();
    }} />}
  </div>;
}
