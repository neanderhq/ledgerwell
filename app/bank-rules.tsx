"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Field, WorkspaceForm } from "./forms";
import { JournalLink } from "./open-items";

type Load = <T>(action: string, input?: Record<string, unknown>) => Promise<T>;
type Account = { code: string; name: string };
type BankRule = { id: string; name: string; account_code: string; statement_text: string; journal_text: string;
  date_window: number; enabled: boolean; version: number };
type Candidate = { reference: string; description: string; amount: string; rule: string; bankDate: string };
type Suggestion = Candidate & { journal: string; line: number; memo: string; journalDate: string };
type Exception = Candidate & { reason: string };
type Preview = { suggestions: Suggestion[]; exceptions: Exception[]; matchRevision: number; truncated: boolean };

function BankRuleEditor({ rule, accounts, load, onSaved }: {
  rule?: BankRule; accounts: Account[]; load: Load; onSaved: () => Promise<void>;
}) {
  const [id, setId] = useState("");
  return <WorkspaceForm label="Save bank rule" onSuccess="Bank rule saved." onSubmit={async form => {
    const retryId = rule?.id ?? (id || crypto.randomUUID());
    setId(retryId);
    await load("bank-rule", {
      id: retryId, version: rule?.version ?? 0, name: form.get("name"), account: form.get("bank-rule-account"),
      statement: form.get("statement"), journal: form.get("journal"), dateWindow: Number(form.get("date-window")),
      enabled: form.get("bank-rule-status") === "enabled",
    });
    await onSaved();
  }}>
    <Field id="name" label="Rule name" initial={rule?.name} />
    <div className="grid gap-2">
      <Label htmlFor="bank-rule-account">Bank or card account</Label>
      <Select name="bank-rule-account" defaultValue={rule?.account_code} required>
        <SelectTrigger id="bank-rule-account" className="min-h-11 w-full"><SelectValue placeholder="Choose account" /></SelectTrigger>
        <SelectContent>{accounts.map(account => <SelectItem key={account.code} value={account.code} className="min-h-11">{account.name}</SelectItem>)}</SelectContent>
      </Select>
    </div>
    <Field id="statement" label="Exact statement description" initial={rule?.statement_text} />
    <Field id="journal" label="Exact posted journal memo" initial={rule?.journal_text} />
    <Field id="date-window" label="Maximum days between dates" type="number" initial={String(rule?.date_window ?? 0)} />
    <div className="grid gap-2">
      <Label htmlFor="bank-rule-status">Rule status</Label>
      <Select name="bank-rule-status" defaultValue={rule?.enabled === false ? "disabled" : "enabled"} required>
        <SelectTrigger id="bank-rule-status" className="min-h-11 w-full"><SelectValue /></SelectTrigger>
        <SelectContent><SelectItem value="enabled" className="min-h-11">Enabled</SelectItem><SelectItem value="disabled" className="min-h-11">Disabled</SelectItem></SelectContent>
      </Select>
    </div>
  </WorkspaceForm>;
}

export function BankRules({ accounts, load }: { accounts: Account[]; load: Load }) {
  const [rules, setRules] = useState<BankRule[]>();
  const [selected, setSelected] = useState<string>();
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [version, setVersion] = useState(0);
  const rulePicker = useRef<HTMLButtonElement>(null);
  const read = useCallback(async () => {
    const saved = await load<BankRule[]>("bank-rules");
    setRules(saved);
    setVersion(value => value + 1);
    setError("");
  }, [load]);
  useEffect(() => {
    void Promise.resolve().then(read).catch(cause => setError(cause instanceof Error ? cause.message : "Could not load bank rules."));
  }, [read]);
  return <div className="grid max-w-2xl gap-5">
    <p className="text-sm text-muted-foreground">Use saved rules to find posted journal lines when reviewing a statement. Each suggestion still needs confirmation.</p>
    <Button type="button" variant="outline" className="min-h-11 w-fit"
      onClick={() => void read().then(() => setMessage("")).catch(cause => setError(cause.message))}>Reload saved rules</Button>
    {error && <p role="alert">{error}</p>}{message && <p role="status">{message}</p>}
    {rules && <>
      <div className="grid min-w-0 gap-2">
        <Label htmlFor="edit-rule">Bank rule</Label>
        <Select value={selected ?? "new"} onValueChange={value => setSelected(value === "new" ? undefined : value)}>
          <SelectTrigger id="edit-rule" ref={rulePicker} className="min-h-11 w-full"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="new" className="min-h-11">New rule</SelectItem>
            {rules.map(rule => <SelectItem key={rule.id} value={rule.id} className="min-h-11 whitespace-normal wrap-anywhere">
              {rule.name} · {rule.account_code} · {rule.statement_text}{rule.enabled ? "" : " · Disabled"}
            </SelectItem>)}
          </SelectContent>
        </Select>
      </div>
      <BankRuleEditor key={`${selected ?? "new"}-${version}`} rule={rules.find(rule => rule.id === selected)}
        accounts={accounts} load={load} onSaved={async () => {
          await read();
          setMessage("Bank rule saved.");
          rulePicker.current?.focus();
        }} />
    </>}
  </div>;
}

export function BankRuleReview({ statement, matchRevision, load, money, readStatement, refresh }: {
  statement: string; matchRevision: number; load: Load; money: (amount: string) => string;
  readStatement: () => Promise<void>; refresh: () => Promise<void>;
}) {
  const [preview, setPreview] = useState<Preview>();
  const [message, setMessage] = useState("");
  const [confirmationError, setConfirmationError] = useState("");
  const previewButton = useRef<HTMLButtonElement>(null);
  const stale = preview !== undefined && preview.matchRevision !== matchRevision;
  return <section className="grid gap-3" aria-label="Bank rule review">
    <WorkspaceForm label="Review bank rule suggestions" buttonRef={previewButton} onSubmit={async () => {
      setMessage("");
      setConfirmationError("");
      try {
        await readStatement();
        setPreview(await load<Preview>("bank-rule-preview?id=" + statement));
      } finally {
        requestAnimationFrame(() => previewButton.current?.focus());
      }
    }} />
    {message && <p role="status">{message}</p>}
    {confirmationError && <p role="alert" className="text-sm text-destructive">{confirmationError}</p>}
    {preview && (stale ? <p role="status">Statement matches changed. Review suggestions again.</p>
      : preview.truncated ? <p role="status">There are more than 100 qualifying rows. Review this statement manually.</p>
      : <>
        {!preview.suggestions.length && !preview.exceptions.length && <p role="status">No unmatched transactions fit the saved rules.</p>}
        <ul className="grid divide-y">
          {preview.suggestions.map(row => <li key={row.reference} className="grid gap-2 py-3">
            <p className="font-medium wrap-anywhere">{row.description} · {money(row.amount)}</p>
            <p className="text-sm text-muted-foreground wrap-anywhere">Bank transaction {row.reference} · {row.bankDate} · {row.rule}</p>
            <p className="text-sm text-muted-foreground wrap-anywhere">Journal {row.journalDate} · <JournalLink id={row.journal}>{row.memo}</JournalLink></p>
            <WorkspaceForm label="Confirm rule match" onSubmit={async () => {
              try {
                await load("bank-rule-match", { id: statement, reference: row.reference, journal: row.journal,
                  line: row.line, matchRevision: preview.matchRevision });
                setPreview(undefined);
                setMessage("Rule match saved. Review suggestions again for remaining rows.");
                await refresh();
              } catch (cause) {
                setPreview(undefined);
                setConfirmationError(cause instanceof Error ? cause.message : "Review the rule suggestions again.");
              } finally {
                requestAnimationFrame(() => previewButton.current?.focus());
              }
            }} />
          </li>)}
          {preview.exceptions.map(row => <li key={row.reference} className="py-3">
            <p className="font-medium wrap-anywhere">{row.description} · {money(row.amount)}</p>
            <p className="text-sm text-muted-foreground wrap-anywhere">Bank transaction {row.reference} · {row.bankDate}</p>
            <p className="text-sm text-muted-foreground wrap-anywhere">{row.rule} · {row.reason}. Review this transaction manually.</p>
          </li>)}
        </ul>
      </>)}
  </section>;
}
