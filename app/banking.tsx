"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import {
  AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter,
  AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { ImportExclusions, MatchPreview, StatementImportReceipt, previewStatement } from "@/server/banking";
import type { ReconciliationReport, ReconciliationReview, SavedReconciliationReport } from "@/server/reconciliation-report";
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
type StatementDetails = {
  lines: BankLine[]; matchRevision: number; importExclusions: ImportExclusions | null;
  voidedAt: string | null; voidReason: string | null;
};
export type Statement = {
  id: string; name: string; starts_on: string; ends_on: string; unmatched: number;
  opening_cents: string; closing_cents: string; imported_by: string; reconciled_at: string | null; voided_at: string | null;
};

const sampleStatement = "reference,date,description,amount\r\nexample-deposit,2027-01-05,Fictional deposit,20.00\r\nexample-fee,2027-01-12,Fictional fee,-5.00\r\n";

export function ImportStatementForm({ accounts, load, refreshStatement, money }: {
  accounts: Account[]; load: Load; refreshStatement: (id: string) => Promise<void>; money: (value: string) => string;
}) {
  const [preview, setPreview] = useState<{
    input: Record<string, unknown>; account: string; result: Awaited<ReturnType<typeof previewStatement>>;
  }>();
  const [receipt, setReceipt] = useState<StatementImportReceipt & { statementUnavailable: boolean }>();
  const [retryingStatement, setRetryingStatement] = useState(false);
  const receiptRegion = useRef<HTMLDivElement>(null);
  const statementHref = receipt ? "#statements/" + encodeURIComponent(receipt.id) : "";
  function openSavedStatement() {
    if (window.location.hash !== statementHref) {
      window.location.hash = statementHref;
      return;
    }
    // Let the record router clear its previous selection before reopening the same hash.
    window.addEventListener("hashchange", () => {
      requestAnimationFrame(() => { window.location.hash = statementHref; });
    }, { once: true });
    window.location.replace("#");
  }
  useEffect(() => {
    if (receipt) receiptRegion.current?.scrollIntoView({ block: "nearest" });
  }, [receipt]);
  const [pending, setPending] = useState(false);
  const [page, setPage] = useState(0);
  const [editingRow, setEditingRow] = useState<number>();
  const [reason, setReason] = useState("");
  const [exclusionError, setExclusionError] = useState("");
  const previewHeading = useRef<HTMLHeadingElement>(null);
  const submitButton = useRef<HTMLButtonElement>(null);
  const reasonInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (preview) previewHeading.current?.focus();
  }, [preview]);
  useEffect(() => {
    if (editingRow !== undefined) reasonInput.current?.focus();
  }, [editingRow]);

  async function updateExclusion(row: number, reason: string | null) {
    if (!preview || pending) return;
    setExclusionError("");
    if (reason !== null && !reason.trim()) {
      setExclusionError("Enter a reason for the exclusion.");
      reasonInput.current?.focus();
      return;
    }
    const exclusions = preview.result.lines.flatMap(line =>
      line.row !== row && line.reason ? [{ row: line.row, reason: line.reason }] : []);
    if (reason !== null) exclusions.push({ row, reason });
    const input = { ...preview.input, exclusions };
    setPending(true);
    try {
      const result = await load<Awaited<ReturnType<typeof previewStatement>>>("bank-import-preview", input);
      setPreview({ ...preview, input, result });
      setEditingRow(undefined);
    } catch (error) {
      setExclusionError(error instanceof Error ? error.message : "Could not update the statement preview.");
      if (reason !== null) requestAnimationFrame(() => reasonInput.current?.focus());
    } finally {
      setPending(false);
    }
  }

  const start = page * 10;
  return <div onInvalid={() => setReceipt(undefined)}>
    <WorkspaceForm label={preview ? "Confirm import" : "Preview statement"} buttonRef={submitButton}
    disabled={pending || retryingStatement || Boolean(preview?.result.problem) || editingRow !== undefined}
    onSubmit={async data => {
      setReceipt(undefined);
      setPending(true);
      try {
        if (preview) {
          const imported = await load<StatementImportReceipt>("bank-import", { ...preview.input, previewHash: preview.result.hash });
          setPreview(undefined);
          try {
            await refreshStatement(imported.id);
            setReceipt({ ...imported, statementUnavailable: false });
          } catch {
            setReceipt({ ...imported, statementUnavailable: true });
          }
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
        setPage(0);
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
        <div><dt className="text-muted-foreground">Difference</dt><dd>{money(preview.result.difference)}</dd></div>
      </dl>
      {preview.result.problem && <p role="status" className="text-sm text-destructive">{preview.result.problem}</p>}
      <div className="grid gap-2 text-sm">
        <p>{preview.result.amountRule} Dates are shown as YYYY-MM-DD.</p>
        <dl aria-label="Column mapping" className="grid gap-1">
          {preview.result.mapping.map(({ field, header }) =>
            <div className="break-words" key={field}><dt className="inline capitalize">{field}</dt>{" "}<dd className="inline text-muted-foreground">← {header}</dd></div>)}
        </dl>
      </div>
      <div className="grid gap-2 text-sm">
        <p>{preview.result.problem || preview.result.count !== preview.result.lines.length
          ? `Included: ${preview.result.count} · Excluded: ${preview.result.lines.length - preview.result.count}`
          : `Validated transactions: ${preview.result.count}`}</p>
        <ul aria-label="Normalized transactions" className="grid divide-y rounded-md border">
          {preview.result.lines.slice(start, start + 10).map(line => <li className="grid min-w-0 gap-2 p-3" key={line.row}>
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0 wrap-anywhere">
                {line.label}
                <div className="text-muted-foreground">{line.date} · {line.reference}</div>
                <div className="text-muted-foreground">Row {line.row}</div>
              </div>
              <div className="tabular-nums">{money(line.cents)}</div>
            </div>
            {line.referenceConflict && <p className="text-destructive">Reference already imported</p>}
            {line.reason && <p className="wrap-anywhere">Excluded · {line.reason}</p>}
            {editingRow === line.row ? <div className="grid min-w-0 gap-2">
              <Label htmlFor="statement-exclusion-reason">Reason for excluding row {line.row}</Label>
              <Input id="statement-exclusion-reason" ref={reasonInput} value={reason} maxLength={200} disabled={pending}
                aria-invalid={Boolean(exclusionError) && !reason.trim()}
                aria-describedby={exclusionError ? "statement-exclusion-error" : undefined}
                className="min-h-11" onChange={event => {
                  setReason(event.target.value);
                  setExclusionError("");
                }} />
              {exclusionError && <p id="statement-exclusion-error" role="alert" className="text-destructive">{exclusionError}</p>}
              <div className="flex flex-wrap gap-2">
                <Button type="button" className="min-h-11" disabled={pending}
                  onClick={() => void updateExclusion(line.row, reason)}>Apply exclusion</Button>
                <Button type="button" variant="outline" className="min-h-11" disabled={pending} onClick={() => {
                  setEditingRow(undefined);
                  setExclusionError("");
                  previewHeading.current?.focus();
                }}>Cancel</Button>
              </div>
            </div> : !preview.result.alreadyImported && <Button type="button" variant="outline" className="w-fit min-h-11"
              disabled={pending || editingRow !== undefined}
              onClick={() => {
                if (line.reason) void updateExclusion(line.row, null);
                else {
                  setExclusionError("");
                  setReason("");
                  setEditingRow(line.row);
                }
              }}>{line.reason ? `Restore row ${line.row}` : `Exclude row ${line.row}`}</Button>}
          </li>)}
        </ul>
        {editingRow === undefined && exclusionError && <p role="alert" className="text-destructive">{exclusionError}</p>}
        {pending && <p role="status">Updating statement…</p>}
        {preview.result.lines.length > 10 && <div className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="outline" className="min-h-11" onClick={() => setPage(page - 1)}
            disabled={page === 0 || pending || editingRow !== undefined}>Previous rows</Button>
          <span role="status">Rows {start + 2}–{Math.min(start + 10, preview.result.lines.length) + 1}</span>
          <Button type="button" variant="outline" className="min-h-11" onClick={() => setPage(page + 1)}
            disabled={start + 10 >= preview.result.lines.length || pending || editingRow !== undefined}>Next rows</Button>
        </div>}
      </div>
      <Button type="button" variant="outline" className="w-fit min-h-11" disabled={pending} onClick={() => {
        setPreview(undefined);
        setEditingRow(undefined);
        setExclusionError("");
        requestAnimationFrame(() => submitButton.current?.focus());
      }}>Edit statement details</Button>
    </section>}
    </WorkspaceForm>
    <div ref={receiptRegion} className={receipt ? "mt-4 grid w-full max-w-2xl gap-2 rounded-lg border bg-card p-4 text-card-foreground" : undefined}>
      <p role="status" aria-atomic="true" className="text-sm wrap-anywhere">{receipt && <>
        <strong className="font-medium">Statement imported.</strong>{" "}
        {receipt.accountName} · {receipt.startsOn} to {receipt.endsOn} · {receipt.lineCount} {receipt.lineCount === 1 ? "line" : "lines"}
      </>}</p>
      {receipt?.statementUnavailable && <>
        <p role="alert" className="text-sm text-destructive">The statement was saved, but Bank statements could not be loaded.</p>
        <WorkspaceForm label="Retry opening statement" variant="outline" onSubmit={async () => {
          setRetryingStatement(true);
          try {
            await refreshStatement(receipt.id);
          } catch {
            throw new Error("Bank statements are still unavailable. Try opening the saved statement again.");
          } finally {
            setRetryingStatement(false);
          }
          openSavedStatement();
        }} />
      </>}
      {receipt && !receipt.statementUnavailable && <Button asChild variant="outline" className="min-h-11 w-fit">
        <a href={statementHref} onClick={event => {
          if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          if (window.location.hash !== statementHref) return;
          event.preventDefault();
          openSavedStatement();
        }}>Open statement</a>
      </Button>}
    </div>
  </div>;
}

export function StatementPanel({ statement, load, money, refresh, canReview, canReadReport }: {
  statement: Statement; load: Load; money: (value: string) => string; refresh: () => Promise<void>; canReview: boolean; canReadReport: boolean;
}) {
  const [details, setDetails] = useState<StatementDetails>();
  const lines = details?.lines;
  const importExclusions = details?.importExclusions;
  const voided = Boolean(details?.voidedAt || statement.voided_at);
  const isOpen = !voided && !statement.reconciled_at;
  const status = useRef<HTMLParagraphElement>(null);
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
    <p ref={status} tabIndex={-1} role="status" className="text-sm text-muted-foreground">
      {statement.starts_on} to {statement.ends_on} · {voided ? "Voided" : statement.reconciled_at ? "Reconciled" : "Open statement"}
    </p>
    <dl className="grid gap-2 sm:grid-cols-3">
      <div><dt className="text-sm text-muted-foreground">Opening balance</dt><dd>{money(statement.opening_cents)}</dd></div>
      <div><dt className="text-sm text-muted-foreground">Closing balance</dt><dd>{money(statement.closing_cents)}</dd></div>
      {!voided && <div><dt className="text-sm text-muted-foreground">Unmatched</dt><dd>{statement.unmatched}</dd></div>}
    </dl>
    {isOpen && !canReview && <p className="text-sm text-muted-foreground">
      A separate reviewer can reconcile this statement after every transaction is matched and the statement balances.
    </p>}
    {voided && details?.voidReason && <p className="text-sm wrap-anywhere">Void reason · {details.voidReason}</p>}
    {importExclusions && <section aria-label="Import receipt" className="grid gap-2">
      <h3 className="font-semibold">Excluded import rows</h3>
      <ul className="grid divide-y rounded-md border">
        {importExclusions.rows.map(line => <li key={line.row} className="grid min-w-0 gap-1 p-3 text-sm wrap-anywhere">
          <p className="font-medium">Row {line.row} · {line.label} · {money(line.cents)}</p>
          <p>{line.date} · {line.reference}</p>
          <p>Reason · {line.reason}</p>
          <details>
            <summary className="min-h-11 cursor-pointer py-3">Original CSV values</summary>
            <dl className="grid gap-2">
              {importExclusions.headers.map((header, index) => <div key={index}>
                <dt className="text-muted-foreground">{header.trim() || `Column ${index + 1}`}</dt>
                <dd className="whitespace-pre-wrap">{line.cells[index]}</dd>
              </div>)}
            </dl>
          </details>
        </li>)}
      </ul>
    </section>}
    {lines && isOpen && <>
      <p className="text-sm">Unmatched transaction total {money(String(lines.filter(line => !line.journal_id)
        .reduce((sum, line) => sum + BigInt(line.amount_cents), 0n)))}</p>
      <SuggestedMatches statement={statement.id} matchRevision={details.matchRevision} load={load} money={money}
        readStatement={read} refresh={refresh} />
      <BankRuleReview statement={statement.id} matchRevision={details.matchRevision} load={load} money={money} readStatement={read}
        refresh={async () => { await Promise.all([read(), refresh()]); }} />
    </>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {!lines && !error && <p role="status" className="text-sm">Loading statement transactions…</p>}
    <ul className="grid divide-y" aria-label="Statement transactions">
      {lines?.slice(start, start + 25).map(line => <li key={line.reference} className="grid gap-3 py-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div><p className="font-medium">{line.description}</p><p className="text-sm text-muted-foreground">{line.bank_date} · {money(line.amount_cents)}</p></div>
          {line.journal_id ? <p className="text-sm">{voided ? "Previously matched" : "Matched"} · {line.payout_sources.length ?
            <a className="underline" href={"#journals/" + line.journal_id}>{line.memo}</a> : line.memo}</p> : isOpen &&
            <div className="flex flex-wrap gap-2">
              <Button type="button" variant="outline" className="min-h-11" onClick={() => void select(line, "single")} disabled={Boolean(statement.reconciled_at)}>Find match</Button>
              {BigInt(line.amount_cents) > 0n && <Button type="button" variant="outline" className="min-h-11"
                onClick={() => void select(line, "payout")} disabled={Boolean(statement.reconciled_at)}>Group card processor payout</Button>}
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
        {isOpen && line.journal_id && <WorkspaceForm label="Clear match" onSubmit={async () => {
          await load("bank-match", { id: statement.id, reference: line.reference, journal: null, matchRevision: details?.matchRevision });
          await Promise.all([read(), refresh()]);
        }} />}
        {isOpen && !line.journal_id && reviewLine?.reference === line.reference && reviewLine.mode === "single" && options?.reference === line.reference && (options.choices.length ? <WorkspaceForm label="Match transaction" onSubmit={async data => {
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
        </WorkspaceForm> : <div role="status" className="grid gap-1 text-sm text-muted-foreground wrap-anywhere">
          <p>No available posted journal lines for {statement.name} match {money(line.amount_cents)}.</p>
          <p>Check the journal account and date. If the matching journal is pending review, ask a separate reviewer to post it. Then return to this statement and choose Find match again.</p>
        </div>)}
        {isOpen && !line.journal_id && details && reviewLine?.reference === line.reference && reviewLine.mode === "payout" &&
          options?.reference === line.reference && <PayoutForm key={line.reference} choices={options.choices}
            statement={statement.id} reference={line.reference} amount={line.amount_cents} revision={details.matchRevision}
            load={load} money={money} saved={async () => {
              setReviewLine(undefined);
              await Promise.all([read(), refresh()]);
            }} />}
        {isOpen && reviewLine?.reference === line.reference && !options && !error &&
          <p role="status" className="text-sm text-muted-foreground">Loading posted journal lines…</p>}
      </li>)}
    </ul>
    {lines && lines.length > 25 && <div className="flex items-center gap-3">
      <Button type="button" variant="outline" className="min-h-11" onClick={() => setPage(page - 1)} disabled={page === 0}>Previous</Button>
      <span className="text-sm">Page {page + 1}</span>
      <Button type="button" variant="outline" className="min-h-11" onClick={() => setPage(page + 1)} disabled={start + 25 >= lines.length}>Next</Button>
    </div>}
    {canReadReport && statement.reconciled_at && <SavedReport key={statement.id} id={statement.id}
      load={load} money={money} reviewRevision={canReview ? details?.matchRevision : undefined} />}
    {canReview && isOpen && details && <>
      <WorkspaceForm label="Reconcile statement" onSuccess="Statement reconciled." onSubmit={async () => {
        await load("bank-reconcile", { id: statement.id, matchRevision: details.matchRevision });
        await refresh();
      }} />
      <VoidStatement onSubmit={async reason => {
        await load("bank-void", { id: statement.id, matchRevision: details.matchRevision, reason });
        await Promise.all([read(), refresh()]);
      }} focusStatus={() => status.current?.focus()} />
    </>}
  </div>;
}

function VoidStatement({ onSubmit, focusStatus }: { onSubmit: (reason: FormDataEntryValue | null) => Promise<void>; focusStatus: () => void }) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const saved = useRef(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const reason = new FormData(event.currentTarget).get("void-reason");
    setPending(true);
    setError("");
    try {
      saved.current = true;
      await onSubmit(reason);
      setOpen(false);
    } catch (cause) {
      saved.current = false;
      setError(cause instanceof Error ? cause.message : "The statement could not be voided.");
    } finally {
      setPending(false);
    }
  }

  return <AlertDialog open={open} onOpenChange={next => {
    if (pending) return;
    setError("");
    setOpen(next);
  }}>
    <AlertDialogTrigger asChild><Button type="button" variant="outline" className="w-fit min-h-11">Void statement</Button></AlertDialogTrigger>
    <AlertDialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto motion-reduce:animate-none"
      onEscapeKeyDown={event => { if (pending) event.preventDefault(); }}
      onCloseAutoFocus={event => {
        if (!saved.current) return;
        event.preventDefault();
        focusStatus();
      }}>
      <AlertDialogHeader>
        <AlertDialogTitle>Void this statement?</AlertDialogTitle>
        <AlertDialogDescription>
          The statement and its matches will stay in history. Voiding releases the matches and lets you import a corrected statement.
        </AlertDialogDescription>
      </AlertDialogHeader>
      <form className="grid gap-4" onSubmit={submit}>
        <div className="grid gap-2">
          <Label htmlFor="void-reason">Reason for voiding</Label>
          <Input id="void-reason" name="void-reason" required maxLength={200} disabled={pending} className="min-h-11" />
        </div>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={pending} className="min-h-11">Cancel</AlertDialogCancel>
          <Button type="submit" variant="destructive" disabled={pending} className="min-h-11">{pending ? "Voiding…" : "Confirm void"}</Button>
        </AlertDialogFooter>
      </form>
    </AlertDialogContent>
  </AlertDialog>;
}

function SuggestedMatches({ statement, matchRevision, load, money, readStatement, refresh }: {
  statement: string; matchRevision: number; load: Load; money: (value: string) => string;
  readStatement: () => Promise<void>; refresh: () => Promise<void>;
}) {
  const [preview, setPreview] = useState<MatchPreview>();
  const [confirming, setConfirming] = useState(false);
  const [notice, setNotice] = useState<{ error?: boolean; text: string }>();
  const previewButton = useRef<HTMLButtonElement>(null);
  const confirmed = useRef(false);
  useLayoutEffect(() => {
    if (confirming || !confirmed.current) return;
    confirmed.current = false;
    previewButton.current?.focus();
  }, [confirming]);
  const stale = preview && preview.matchRevision !== matchRevision;
  const exceptionText = {
    ambiguous: "Ambiguous match",
    used: "The journal line is already used",
    unavailable: "No available same-date match",
  };
  return <section className="grid gap-3" aria-label="Suggested statement matches">
    <WorkspaceForm label="Preview suggested matches" variant="outline" disabled={confirming} buttonRef={previewButton}
      onSettled={() => previewButton.current?.focus()} onSubmit={async () => {
      setNotice(undefined);
      setPreview(undefined);
      await readStatement();
      setPreview(await load<MatchPreview>("bank-match-preview?id=" + encodeURIComponent(statement)));
    }} />
    {notice && <p role={notice.error ? "alert" : "status"} className={notice.error ? "text-sm text-destructive" : "text-sm"}>{notice.text}</p>}
    {preview && (stale ? <p role="status">Statement matches changed. Preview the statement again.</p>
      : !preview.suggestions.length && !preview.exceptions.length ? <p role="status">No unmatched transactions.</p>
      : <>
        <p role="status" className="text-sm">{preview.suggestions.length} suggested {preview.suggestions.length === 1 ? "match" : "matches"} · {preview.exceptions.length} for manual review</p>
        {preview.truncated && <p className="text-sm text-muted-foreground">Showing the first 100 unmatched transactions.</p>}
        <p className="text-sm text-muted-foreground">Suggestions use the same account, signed amount and date.</p>
        <ul className="grid divide-y">
          {preview.suggestions.map(row => <li key={row.reference} className="grid gap-1 py-3">
            <p className="font-medium wrap-anywhere">{row.description} · {money(row.amount)}</p>
            <p className="text-sm text-muted-foreground wrap-anywhere">{row.reference} · {row.date} · <a className="underline"
              href={"#journals/" + row.journal}>{row.memo}</a></p>
          </li>)}
          {preview.exceptions.map(row => <li key={row.reference} className="grid gap-1 py-3">
            <p className="font-medium wrap-anywhere">{row.description} · {money(row.amount)}</p>
            <p className="text-sm text-muted-foreground wrap-anywhere">{row.reference} · {row.date} · {exceptionText[row.reason]}. Review manually.</p>
          </li>)}
        </ul>
        {preview.suggestions.length > 0 && <WorkspaceForm label="Confirm suggested matches" onSubmit={async () => {
          setConfirming(true);
          setNotice(undefined);
          try {
            const matches = preview.suggestions.map(({ reference, journal, line }) => ({ reference, journal, line }));
            const { matched } = await load<{ matched: number }>("bank-match-confirm", { id: statement, matchRevision: preview.matchRevision, matches });
            setNotice({ text: matched === 1 ? "1 suggested match saved." : `${matched} suggested matches saved.` });
            await Promise.all([readStatement(), refresh()]).catch(() => {
              setNotice({ error: true, text: "Matches were saved. Reload the statement to see them." });
            });
          } catch (cause) {
            setNotice({ error: true, text: cause instanceof Error ? cause.message : "Preview the statement again." });
          } finally {
            setPreview(undefined);
            confirmed.current = true;
            setConfirming(false);
          }
        }} />}
      </>)}
  </section>;
}

function SavedReport({ id, load, money, reviewRevision }: {
  id: string; load: Load; money: (value: string) => string; reviewRevision?: number;
}) {
  const [report, setReport] = useState<SavedReconciliationReport>();
  const [error, setError] = useState("");
  const [review, setReview] = useState<ReconciliationReview | null>();
  const [reviewError, setReviewError] = useState("");
  const [notice, setNotice] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  const query = "?id=" + encodeURIComponent(id);
  useEffect(() => {
    let current = true;
    load<SavedReconciliationReport>("reconciliation-report" + query).then(value => {
      if (current) setReport(value);
    }, reason => {
      if (current) setError(reason instanceof Error ? reason.message : "Could not load the saved report.");
    });
    return () => { current = false; };
  }, [load, query]);
  useEffect(() => {
    if (reviewRevision === undefined) return;
    let current = true;
    load<ReconciliationReview | null>("reconciliation-review" + query).then(value => {
      if (current) setReview(value);
    }, reason => {
      if (current) setReviewError(reason instanceof Error ? reason.message : "Could not load the current reconciliation.");
    });
    return () => { current = false; };
  }, [load, query, reviewRevision]);

  async function reloadReview() {
    const current = await load<ReconciliationReview | null>("reconciliation-review" + query);
    if (!current) {
      setReport(await load<SavedReconciliationReport>("reconciliation-report" + query));
      heading.current?.focus();
    }
    setReview(current);
    setReviewError("");
  }

  return <>
    <section className="grid gap-3 rounded-md border p-4">
      <h3 ref={heading} tabIndex={-1} className="font-semibold">Saved reconciliation report</h3>
      <p role="status" className={notice ? "text-sm" : "sr-only"}>{notice}</p>
      {error ? <p className="text-sm text-muted-foreground">{error}</p> :
        !report ? <p role="status" className="text-sm text-muted-foreground">Loading saved report…</p> : <>
        <ReportDetails report={report} money={money} />
        <div className="flex flex-wrap gap-2">
          <Button asChild variant="outline" className="min-h-11 w-fit">
            <a href={"/api/ledger/reconciliation-export" + query} download>Download CSV</a>
          </Button>
          {report.reapproved && <Button asChild variant="outline" className="min-h-11 w-fit">
            <a href={"/api/ledger/reconciliation-export" + query + "&view=original"} download>Download original CSV</a>
          </Button>}
        </div>
      </>}
    </section>
    {reviewRevision !== undefined && review === undefined && !reviewError &&
      <p role="status" className="text-sm text-muted-foreground">Checking reconciliation approval…</p>}
    {reviewError && reviewRevision !== undefined && <WorkspaceForm label="Retry loading current reconciliation" variant="outline" onSubmit={reloadReview}>
      <p role="alert" className="text-sm text-destructive">{reviewError}</p>
    </WorkspaceForm>}
    {review && reviewRevision !== undefined && <section aria-label="Reconciliation reapproval" className="grid gap-3 rounded-md border p-4">
      <h3 className="font-semibold">Review updated reconciliation</h3>
      <p className="text-sm">The approved ledger balance was {money(review.approvedLedgerClose)}. Review the current report before closing this period.</p>
      <ReportDetails report={review.report} money={money} />
      {review.report.unexplained === "0" ? <WorkspaceForm key={review.reviewToken} label="Reapprove reconciliation"
        errorAction={() => <Button type="button" variant="outline" className="min-h-11 w-fit" onClick={() => {
          void reloadReview().catch(reason => setReviewError(reason.message));
        }}>Load current review</Button>}
        onSubmit={async () => {
          await load("bank-reconcile", { id, matchRevision: reviewRevision, reviewToken: review.reviewToken });
          setReport({ ...review.report, reapproved: true });
          setReview(null);
          setNotice("Reconciliation reapproved.");
          heading.current?.focus();
        }} /> : <p className="text-sm">Resolve the unexplained ledger difference, then open this statement again to review it.</p>}
    </section>}
  </>;
}

function ReportDetails({ report, money }: { report: ReconciliationReport; money: (value: string) => string }) {
  return <>
    <dl className="grid grid-cols-2 gap-3">
      {([["Statement close", report.statementClose], ["Ledger close", report.ledgerClose],
        ["Outstanding net", report.outstandingNet], ["Unexplained difference", report.unexplained]] as const)
        .map(([label, value]) => <div key={label}><dt className="text-sm text-muted-foreground">{label}</dt><dd className="break-words">{money(value)}</dd></div>)}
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
  </>;
}
