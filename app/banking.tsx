"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { previewStatement } from "@/server/banking";
import type { ReconciliationReport } from "@/server/reconciliation-report";
import { BankRuleReview } from "./bank-rules";
import { PayoutForm, PayoutSummary, type PayoutSource } from "./payout-form";
import { Field, WorkspaceForm } from "./forms";

type Load = <T>(action: string, body?: Record<string, unknown>) => Promise<T>;
type Account = { code: string; name: string };
type Candidate = { id: string; memo: string; book_date: string; line_no: number };
type BankLine = {
  reference: string; bank_date: string; description: string; amount_cents: string;
  journal_id: string | null; memo: string | null; payout_sources: PayoutSource[];
};
type StatementDetails = { lines: BankLine[]; matchRevision: number };
export type Statement = {
  id: string; name: string; starts_on: string; ends_on: string; unmatched: number;
  opening_cents: string; closing_cents: string; imported_by: string; reconciled_at: string | null;
};

const sampleStatement = "reference,date,description,amount\r\nexample-deposit,2027-01-05,Fictional deposit,20.00\r\nexample-fee,2027-01-12,Fictional fee,-5.00\r\n";

export function ImportStatementForm({ accounts, load, refresh, money }: {
  accounts: Account[]; load: Load; refresh: () => Promise<void>; money: (value: string) => string;
}) {
  const [preview, setPreview] = useState<{
    input: Record<string, unknown>; account: string; result: Awaited<ReturnType<typeof previewStatement>>;
  }>();
  const [pending, setPending] = useState(false);
  const previewHeading = useRef<HTMLHeadingElement>(null);
  const submitButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (preview) previewHeading.current?.focus();
  }, [preview]);

  return <WorkspaceForm label={preview ? "Confirm import" : "Preview statement"} buttonRef={submitButton}
    onSuccess={preview ? "Statement imported. Open Bank statements to match its transactions." : undefined}
    onSubmit={async data => {
      setPending(true);
      try {
        if (preview) {
          await load("bank-import", { ...preview.input, previewHash: preview.result.hash });
          await refresh();
          setPreview(undefined);
          return;
        }
        const file = data.get("statement-file");
        if (!(file instanceof File) || file.size < 1 || file.size > 240000) throw new Error("Choose a CSV file up to 240 KB.");
        const account = String(data.get("bank-account"));
        const input = {
          id: crypto.randomUUID(), account, start: data.get("statement-start"), end: data.get("statement-end"),
          opening: data.get("opening"), closing: data.get("closing"), csv: await file.text(), csvFormat: data.get("csv-format"),
        };
        const result = await load<Awaited<ReturnType<typeof previewStatement>>>("bank-import-preview", input);
        setPreview({ input, account: accounts.find(item => item.code === account)?.name ?? account, result });
      } finally {
        setPending(false);
      }
    }}>
    <fieldset disabled={pending || !!preview} className={preview ? "hidden" : "grid min-w-0 gap-5"}>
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
          Use YYYY-MM-DD, YYYY/MM/DD, or slash dates where only one date order is possible. For example, 6/18/2027 works; 6/7/2027 needs YYYY-MM-DD.
        </p>
        <Button asChild variant="outline" className="w-fit min-h-11">
          <a href={"data:text/csv;charset=utf-8," + encodeURIComponent(sampleStatement)} download="ledgerwell-statement-sample.csv">Download sample CSV</a>
        </Button>
        <p className="text-sm text-muted-foreground">The fictional sample uses January 2027, an opening balance of $100.00 and a closing balance of $115.00.</p>
        <details className="text-sm text-muted-foreground">
          <summary className="min-h-11 cursor-pointer py-3">Accepted column names</summary>
          <p>Use one name for each needed column. Order and capitalization can vary.</p>
          <ul className="list-disc space-y-1 pl-5">
            <li>Reference, Ref, or Transaction ID</li>
            <li>Date, Transaction Date, or Posted Date</li>
            <li>Description, Memo, or Details</li>
            <li>Amount or Transaction Amount for signed amounts</li>
            <li>Debit or Debit Amount, and Credit or Credit Amount for separate columns</li>
          </ul>
        </details>
      </div>
      <div className="grid gap-2">
        <Label htmlFor="csv-format">Amount convention</Label>
        <Select name="csv-format" defaultValue="signed" required>
          <SelectTrigger id="csv-format" aria-describedby="csv-format-hint" className="min-h-11 w-full"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="signed">Signed amount</SelectItem>
            <SelectItem value="signed-reversed">Signed amount, reverse signs</SelectItem>
            <SelectItem value="debit-negative">Debit negative, credit positive</SelectItem>
            <SelectItem value="debit-positive">Debit positive, credit negative</SelectItem>
          </SelectContent>
        </Select>
        <p id="csv-format-hint" className="text-sm text-muted-foreground">
          Choose the signs that match your ledger account. For separate columns, enter a positive value in one and leave the other blank or zero.
        </p>
      </div>
    </fieldset>
    {preview && <section aria-labelledby="statement-preview-title" className="grid min-w-0 gap-4">
      <h3 id="statement-preview-title" tabIndex={-1} ref={previewHeading} className="font-semibold">Statement preview</h3>
      <p className="break-words text-sm">{preview.account} · {preview.result.startsOn} to {preview.result.endsOn}</p>
      {preview.result.alreadyImported && <p className="text-sm">This statement is already imported. Confirming will reuse it.</p>}
      <dl className="grid gap-3 text-sm sm:grid-cols-3">
        {[["Opening balance", preview.result.opening], ["Net movement", preview.result.movement], ["Closing balance", preview.result.closing]].map(([label, value]) =>
          <div key={label}><dt className="text-muted-foreground">{label}</dt><dd>{money(value)}</dd></div>)}
      </dl>
      <div className="grid gap-2 text-sm">
        <p>{preview.result.amountRule} Dates are shown as YYYY-MM-DD.</p>
        <dl aria-label="Column mapping" className="grid gap-1">
          {preview.result.mapping.map(({ field, header }) =>
            <div className="break-words" key={field}><dt className="inline capitalize">{field}</dt>{" "}<dd className="inline text-muted-foreground">← {header}</dd></div>)}
        </dl>
      </div>
      <div className="grid gap-2 text-sm">
        <p>{preview.result.count > preview.result.lines.length
          ? `Showing the first ${preview.result.lines.length} of ${preview.result.count} validated transactions.`
          : `Validated transactions: ${preview.result.count}`}</p>
        <ul aria-label="Normalized transactions" className="grid divide-y rounded-md border">
          {preview.result.lines.map(line => <li className="grid min-w-0 gap-1 p-3 sm:grid-cols-[minmax(0,1fr)_auto]" key={line.reference}>
            <div className="break-words">{line.label}<div className="text-muted-foreground">{line.date} · {line.reference}</div></div>
            <div className="tabular-nums">{money(line.cents)}</div>
          </li>)}
        </ul>
      </div>
      <Button type="button" variant="outline" className="w-fit min-h-11" disabled={pending} onClick={() => {
        setPreview(undefined);
        requestAnimationFrame(() => submitButton.current?.focus());
      }}>Edit statement details</Button>
    </section>}
  </WorkspaceForm>;
}

export function StatementPanel({ statement, load, money, refresh, canReview, canReadReport }: {
  statement: Statement; load: Load; money: (value: string) => string; refresh: () => Promise<void>; canReview: boolean; canReadReport: boolean;
}) {
  const [details, setDetails] = useState<StatementDetails>();
  const lines = details?.lines;
  const [reviewLine, setReviewLine] = useState<{ reference: string; mode: "single" | "payout" }>();
  const [page, setPage] = useState(0);
  const [error, setError] = useState("");
  const [options, setOptions] = useState<{ reference: string; choices: Candidate[] }>();
  const selection = useRef(0);
  const query = "id=" + encodeURIComponent(statement.id);
  const read = useCallback(async () => setDetails(await load<StatementDetails>("statement?" + query)), [load, query]);
  useEffect(() => { Promise.resolve().then(read).catch(reason => setError(reason.message)); }, [read]);
  async function select(line: BankLine, mode: "single" | "payout") {
    const request = ++selection.current;
    setOptions(undefined);
    setReviewLine({ reference: line.reference, mode });
    setError("");
    try {
      const choices = await load<Candidate[]>("bank-candidates?" + query + "&reference=" + encodeURIComponent(line.reference));
      if (request === selection.current) setOptions({ reference: line.reference, choices });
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
          <div><p className="font-medium">{line.description}</p><p className="text-sm text-muted-foreground">{line.bank_date} · {money(line.amount_cents)}</p></div>
          {line.journal_id ? <p className="text-sm">Matched · {line.payout_sources.length ?
            <a className="underline" href={"#journals/" + line.journal_id}>{line.memo}</a> : line.memo}</p> :
            <div className="flex flex-wrap gap-2">
              <Button type="button" variant="outline" className="min-h-11" onClick={() => void select(line, "single")} disabled={Boolean(statement.reconciled_at)}>Find match</Button>
              {BigInt(line.amount_cents) > 0n && <Button type="button" variant="outline" className="min-h-11"
                onClick={() => void select(line, "payout")} disabled={Boolean(statement.reconciled_at)}>Group card payout</Button>}
            </div>}
        </div>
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
        {!line.journal_id && reviewLine?.reference === line.reference && reviewLine.mode === "single" && options?.reference === line.reference && (options.choices.length ? <WorkspaceForm label="Match transaction" onSubmit={async data => {
          const choice = options.choices.find(option => `${option.id}:${option.line_no}` === data.get("match-choice"));
          if (!choice) throw new Error("Select a posted journal line.");
          await load("bank-match", { id: statement.id, reference: line.reference, journal: choice.id, line: choice.line_no, matchRevision: details?.matchRevision });
          setReviewLine(undefined);
          await Promise.all([read(), refresh()]);
        }}>
          <div className="grid gap-2">
            <Label htmlFor="match-choice">Posted journal line</Label>
            <Select name="match-choice" required>
              <SelectTrigger id="match-choice" className="min-h-11 w-full"><SelectValue placeholder="Choose journal line" /></SelectTrigger>
              <SelectContent>{options.choices.map(option => <SelectItem key={`${option.id}:${option.line_no}`} value={`${option.id}:${option.line_no}`}>{option.book_date} · {option.memo}</SelectItem>)}</SelectContent>
            </Select>
          </div>
        </WorkspaceForm> : <p className="text-sm text-muted-foreground">No available posted lines have this amount.</p>)}
        {!line.journal_id && details && reviewLine?.reference === line.reference && reviewLine.mode === "payout" &&
          options?.reference === line.reference && <PayoutForm key={line.reference} choices={options.choices}
            statement={statement.id} reference={line.reference} amount={line.amount_cents} revision={details.matchRevision}
            load={load} money={money} saved={async () => {
              setReviewLine(undefined);
              await Promise.all([read(), refresh()]);
            }} />}
        {reviewLine?.reference === line.reference && !options && !error &&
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
