"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { ReconciliationReport } from "@/server/reconciliation-report";
import { BankRuleReview } from "./bank-rules";
import { PayoutForm, PayoutSummary, type PayoutSource } from "./payout-form";
import { Field, WorkspaceForm } from "./forms";

type Load = <T>(action: string, body?: Record<string, unknown>) => Promise<T>;
type Account = { code: string; name: string };
type LedgerAccount = Account & { bank_account: boolean };
type Candidate = { id: string; memo: string; book_date: string; line_no: number; bill_references: string[] };
type BankLine = {
  reference: string; bank_date: string; description: string; amount_cents: string;
  journal_id: string | null; memo: string | null; payout_sources: PayoutSource[];
  categorization_id: string | null; categorization_posted: boolean;
};
type StatementDetails = { lines: BankLine[]; matchRevision: number };
export type Statement = {
  id: string; account_code: string; name: string; starts_on: string; ends_on: string; unmatched: number;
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

type Allocation = { account: FormDataEntryValue | null; amount: FormDataEntryValue | null };

function CategorizationForm({ line, accounts, amount, save }: {
  line: BankLine; accounts: Account[]; amount: string; save: (journal: string, allocations: Allocation[]) => Promise<void>;
}) {
  const id = useId();
  const journal = useRef<string>(undefined);
  const nextRow = useRef(1);
  const [rows, setRows] = useState([0]);
  if (!accounts.length) return <p className="text-sm">No allocation accounts are available.</p>;
  return <WorkspaceForm label="Save categorization draft" onSubmit={data => {
    journal.current ??= crypto.randomUUID();
    return save(journal.current, rows.map(key => ({ account: data.get(`${id}-account-${key}`), amount: data.get(`${id}-amount-${key}`) })));
  }}>
    <p className="text-sm">Allocate {amount} for {line.description} using positive amounts. Another reviewer must post the draft before it can be matched.</p>
    {rows.map((key, index) => {
      const accountId = `${id}-account-${key}`;
      const amountId = `${id}-amount-${key}`;
      return <div className="grid gap-3 sm:grid-cols-2" key={key}>
        <div className="grid gap-2"><Label htmlFor={accountId}>Account {index + 1}</Label>
          <Select name={accountId} required><SelectTrigger id={accountId} className="min-h-11 w-full min-w-0"><SelectValue placeholder="Choose account" /></SelectTrigger>
            <SelectContent position="popper" className="max-w-(--radix-select-content-available-width)">
              {accounts.map(account => <SelectItem className="wrap-anywhere" key={account.code} value={account.code}>{account.name}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
        <div className="grid gap-2"><Label htmlFor={amountId}>Amount {index + 1}</Label>
          <Input id={amountId} name={amountId} inputMode="decimal" className="min-h-11" maxLength={15} required />
        </div>
        {rows.length > 1 && <Button className="min-h-11 w-fit" type="button" variant="outline"
          onClick={() => setRows(rows.filter(row => row !== key))}>Remove allocation {index + 1}</Button>}
      </div>;
    })}
    <Button className="min-h-11 w-fit" type="button" variant="outline" disabled={rows.length === 20}
      onClick={() => setRows([...rows, nextRow.current++])}>Add allocation</Button>
  </WorkspaceForm>;
}

export function StatementPanel({ statement, accounts, load, money, refresh, canReview, canReadReport }: {
  statement: Statement; accounts: LedgerAccount[]; load: Load; money: (value: string) => string;
  refresh: () => Promise<void>; canReview: boolean; canReadReport: boolean;
}) {
  const [details, setDetails] = useState<StatementDetails>();
  const lines = details?.lines;
  const [reviewLine, setReviewLine] = useState<{ reference: string; mode: "single" | "payout" | "categorize" }>();
  const [page, setPage] = useState(0);
  const [error, setError] = useState("");
  const [options, setOptions] = useState<{ reference: string; choices: Candidate[]; bill: string }>();
  const selection = useRef(0);
  const query = "id=" + encodeURIComponent(statement.id);
  const read = useCallback(async () => setDetails(await load<StatementDetails>("statement?" + query)), [load, query]);
  useEffect(() => { Promise.resolve().then(read).catch(reason => setError(reason.message)); }, [read]);
  async function select(line: BankLine, mode: "single" | "payout" | "categorize", bill = "") {
    const request = ++selection.current;
    setOptions(undefined);
    setReviewLine({ reference: line.reference, mode });
    setError("");
    if (mode === "categorize") return;
    try {
      const params = new URLSearchParams({ id: statement.id, reference: line.reference });
      if (bill) params.set("bill", bill);
      const choices = await load<Candidate[]>("bank-candidates?" + params);
      if (request === selection.current) setOptions({ reference: line.reference, choices, bill });
    } catch (reason) {
      if (request === selection.current) setError(reason instanceof Error ? reason.message : "Could not load matching journal lines.");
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
    {lines && !statement.reconciled_at && <>
      <p className="text-sm">Unmatched transaction total {money(String(lines.filter(line => !line.journal_id)
        .reduce((sum, line) => sum + BigInt(line.amount_cents), 0n)))}</p>
      <BankRuleReview statement={statement.id} matchRevision={details.matchRevision} load={load} money={money} readStatement={read}
        refresh={async () => { await Promise.all([read(), refresh()]); }} />
    </>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {!lines && !error && <p role="status" className="text-sm">Loading statement transactions…</p>}
    <ul className="grid divide-y">
      {lines?.slice(start, start + 25).map(line => <li key={line.reference} className="grid gap-3 py-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0 break-words"><p className="font-medium">{line.description}</p>
            <p className="text-sm text-muted-foreground">{line.bank_date} · {money(line.amount_cents)} · {line.reference}</p></div>
          {line.journal_id ? <p className="text-sm">Matched · {line.payout_sources.length ?
            <a className="underline" href={"#journals/" + line.journal_id}>{line.memo}</a> : line.memo}</p> :
            <div className="flex flex-wrap gap-2">
              <Button type="button" variant="outline" className="min-h-11" onClick={() => void select(line, "single")} disabled={Boolean(statement.reconciled_at)}>Find match</Button>
              {!line.categorization_id && <Button type="button" variant="outline" className="min-h-11"
                onClick={() => void select(line, "categorize")} disabled={Boolean(statement.reconciled_at)}>Categorize or split</Button>}
              {!line.categorization_id && BigInt(line.amount_cents) > 0n && <Button type="button" variant="outline" className="min-h-11"
                onClick={() => void select(line, "payout")} disabled={Boolean(statement.reconciled_at)}>Group card payout</Button>}
            </div>}
        </div>
        {!line.journal_id && line.categorization_id && <p className="text-sm">
          {line.categorization_posted ? "Categorization posted. Match it to the transaction." : "Categorization is awaiting independent posting."}{" "}
          <a className="underline" href={"#journals/" + line.categorization_id}>Open categorization journal</a>
        </p>}
        {!line.journal_id && !line.categorization_id && reviewLine?.reference === line.reference && reviewLine.mode === "categorize" &&
          <CategorizationForm line={line} accounts={accounts.filter(account => !account.bank_account && !["1100", "2000"].includes(account.code))}
            amount={money(line.amount_cents)} save={async (journal, allocations) => {
              await load("bank-categorize", { id: statement.id, reference: line.reference, journal, allocations });
              await Promise.all([read(), refresh()]);
              setReviewLine(undefined);
            }} />}
        {line.payout_sources.length > 0 && <>
          <PayoutSummary sources={line.payout_sources} deposit={line.amount_cents} money={money} />
          <ul className="grid gap-2 text-sm" aria-label="Matched payout components">
            {line.payout_sources.map(source => <li key={source.id + ":" + source.line_no}>
              <a className="break-words underline" href={"#journals/" + source.id}>{source.memo}</a>
              <span className="text-muted-foreground"> · {source.book_date} · <span className="whitespace-nowrap">{money(source.amount_cents)}</span></span>
            </li>)}
          </ul>
        </>}
        {!statement.reconciled_at && line.journal_id && <WorkspaceForm label="Clear match" onSubmit={async () => {
          await load("bank-match", { id: statement.id, reference: line.reference, journal: null, matchRevision: details?.matchRevision });
          await Promise.all([read(), refresh()]);
        }} />}
        {!line.journal_id && !line.categorization_id && reviewLine?.reference === line.reference && reviewLine.mode === "single" &&
          <WorkspaceForm label="Find by bill reference" variant="outline" onSubmit={data => select(line, "single", String(data.get("bill-reference") ?? "").trim())}>
            <div className="grid gap-2"><Label htmlFor="bill-reference">Bill reference</Label>
              <Input id="bill-reference" name="bill-reference" maxLength={80} className="min-h-11" />
            </div>
          </WorkspaceForm>}
        {!line.journal_id && reviewLine?.reference === line.reference && reviewLine.mode === "single" && options?.reference === line.reference && (options.choices.length ? <WorkspaceForm key={options.bill} label="Match transaction" onSubmit={async data => {
          const choice = options.choices.find(option => `${option.id}:${option.line_no}` === data.get("match-choice"));
          if (!choice) throw new Error("Select a posted journal line.");
          await load("bank-match", { id: statement.id, reference: line.reference, journal: choice.id, line: choice.line_no, matchRevision: details?.matchRevision });
          setReviewLine(undefined);
          await Promise.all([read(), refresh()]);
        }}>
          <div className="grid gap-2">
            <Label htmlFor="match-choice">Posted journal line</Label>
            <Select name="match-choice" required>
              <SelectTrigger id="match-choice" className="min-h-11 w-full min-w-0"><SelectValue placeholder="Choose journal line" /></SelectTrigger>
              <SelectContent position="popper" className="max-w-(--radix-select-content-available-width)">{options.choices.map(option => <SelectItem className="wrap-anywhere" key={`${option.id}:${option.line_no}`} value={`${option.id}:${option.line_no}`}>
                {option.book_date} · {option.memo}{option.bill_references.length > 0 && ` · Bills ${option.bill_references.join(", ")}`}
              </SelectItem>)}</SelectContent>
            </Select>
          </div>
        </WorkspaceForm> : <p role="status" className="text-sm text-muted-foreground">{options.bill ?
          "No available posted bill payments match this reference and amount." : "No available posted lines have this amount."}</p>)}
        {!line.journal_id && details && reviewLine?.reference === line.reference && reviewLine.mode === "payout" &&
          options?.reference === line.reference && <PayoutForm key={line.reference} choices={options.choices}
            statement={statement.id} reference={line.reference} amount={line.amount_cents} revision={details.matchRevision}
            load={load} money={money} saved={async () => {
              setReviewLine(undefined);
              await Promise.all([read(), refresh()]);
            }} />}
        {reviewLine?.reference === line.reference && reviewLine.mode !== "categorize" && !options && !error &&
          <p role="status" className="text-sm text-muted-foreground">Loading posted journal lines…</p>}
      </li>)}
    </ul>
    {lines && lines.length > 25 && <div className="flex items-center gap-3">
      <Button type="button" variant="outline" className="min-h-11" onClick={() => setPage(page - 1)} disabled={page === 0}>Previous</Button>
      <span className="text-sm">Page {page + 1}</span>
      <Button type="button" variant="outline" className="min-h-11" onClick={() => setPage(page + 1)} disabled={start + 25 >= lines.length}>Next</Button>
    </div>}
    {canReadReport && statement.reconciled_at && <SavedReport key={statement.id} id={statement.id} load={load} money={money} />}
    {canReview && !statement.reconciled_at && details && <WorkspaceForm label="Reconcile statement" onSuccess="Statement reconciled." onSubmit={async () => {
      await load("bank-reconcile", { id: statement.id, matchRevision: details.matchRevision });
      await refresh();
    }} />}
  </div>;
}

function SavedReport({ id, load, money }: { id: string; load: Load; money: (value: string) => string }) {
  const [report, setReport] = useState<ReconciliationReport>();
  const [error, setError] = useState("");
  const query = "?id=" + encodeURIComponent(id);
  useEffect(() => {
    let current = true;
    load<ReconciliationReport>("reconciliation-report" + query).then(value => {
      if (current) setReport(value);
    }, reason => {
      if (current) setError(reason instanceof Error ? reason.message : "Could not load the saved report.");
    });
    return () => { current = false; };
  }, [load, query]);
  return <section className="grid gap-3 rounded-md border p-4">
    <h3 className="font-semibold">Saved reconciliation report</h3>
    {error ? <p className="text-sm text-muted-foreground">{error}</p> :
      !report ? <p role="status" className="text-sm text-muted-foreground">Loading saved report…</p> : <>
      <dl className="grid grid-cols-2 gap-3">
        {([["Statement close", report.statementClose], ["Ledger close", report.ledgerClose],
          ["Outstanding net", report.outstandingNet], ["Unexplained difference", report.unexplained]] as const)
          .map(([label, value]) => <div key={label}><dt className="text-sm text-muted-foreground">{label}</dt><dd>{money(value)}</dd></div>)}
      </dl>
      <div className="grid gap-2">
        <h4 className="text-sm font-semibold">Matched journal lines</h4>
        <ul className="grid max-h-60 gap-2 overflow-auto text-sm">
          {report.matched.map(line => <li key={line.reference}>
            <a className="break-words underline" href={"#journals/" + line.journal_id}>{line.memo}</a>
            <span className="text-muted-foreground"> · {line.reference} · <span className="whitespace-nowrap">{money(line.cents)}</span></span>
          </li>)}
        </ul>
      </div>
      <div className="grid gap-2">
        <h4 className="text-sm font-semibold">Outstanding journal lines</h4>
        {report.outstanding.length ? <ul className="grid gap-2 text-sm">
          {report.outstanding.map(line => <li key={line.journal_id + ":" + line.line_no}>
            <a className="break-words underline" href={"#journals/" + line.journal_id}>{line.memo}</a>
            <span className="text-muted-foreground"> · {line.book_date} · <span className="whitespace-nowrap">{money(line.cents)}</span></span>
          </li>)}
        </ul> : <p className="text-sm text-muted-foreground">No outstanding journal lines at this close.</p>}
      </div>
      <Button asChild variant="outline" className="w-fit">
        <a href={"/api/ledger/reconciliation-export" + query} download>Download CSV</a>
      </Button>
    </>}
  </section>;
}
