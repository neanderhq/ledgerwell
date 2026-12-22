"use client";

import { type ReactNode, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { DepartmentField, departmentLabel, type Department } from "./departments";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Field, WorkspaceForm } from "./forms";

import type { ReceivablesTieOut } from "@/server/customer-receipts";
import type { OpenItem as Item } from "@/server/open-items";

type Load = <T>(action: string, input?: Record<string, unknown>) => Promise<T>;
type Account = { code: string; name: string; kind: string; bank_account: boolean };
export type Supplier = { id: string; name: string };
type InvoiceDraft = {
  id: string; counterparty: string; reference: string; date: string; due: string; restriction?: string;
  edit: {
    revision: string; account: string; department: string | null; subtotalCents: string;
    tax: { jurisdiction: string; reference: string; taxableCents: string; chargedCents: string } | null;
  } | null;
};
type EntryProps = { accounts: Account[]; departments: Department[]; load: Load; refresh: () => Promise<void> };
const today = () => new Date().toISOString().slice(0, 10);

export function postedInvoiceGuidance(taxBearing: boolean) {
  return taxBearing ? "Posted invoice. Use the billing provider to correct an invoice with sales tax."
    : "Posted invoice. Use a credit settlement in Receivables to correct an outstanding balance.";
}

function dollars(cents: string) {
  const digits = cents.padStart(3, "0");
  return digits.slice(0, -2) + "." + digits.slice(-2);
}

export function JournalLink({ id, children }: { id: string; children: ReactNode }) {
  const href = "#journals/" + id;
  return <a className="inline-flex min-h-11 w-fit max-w-full items-center wrap-anywhere underline" href={href} onClick={event => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || window.location.hash !== href) return;
    event.preventDefault();
    // Reset the record router before reopening a journal from another view.
    window.addEventListener("hashchange", () => {
      requestAnimationFrame(() => { window.location.hash = href; });
    }, { once: true });
    window.location.replace("#");
  }}>{children}</a>;
}

function AccountField({ id, choices, initial, label = "Account", onValueChange }: {
  id: string; choices: Account[]; initial?: string; label?: string; onValueChange?: (value: string) => void;
}) {
  return <div className="grid gap-2">
    <Label htmlFor={id}>{label}</Label>
    <Select name={id} required defaultValue={initial} onValueChange={onValueChange}>
      <SelectTrigger id={id} className="min-h-11 w-full"><SelectValue placeholder="Choose account" /></SelectTrigger>
      <SelectContent>{choices.map(account => <SelectItem key={account.code} value={account.code} className="min-h-11">{account.code} · {account.name}</SelectItem>)}</SelectContent>
    </Select>
  </div>;
}

function invoiceFormData(data: FormData) {
  return {
    ...Object.fromEntries(data),
    department: data.get("department") === "all" ? null : data.get("department"),
    tax: data.has("include-tax") ? {
      jurisdiction: data.get("tax-jurisdiction"), reference: data.get("tax-reference"),
      taxable: data.get("taxable"), charged: data.get("tax-charged"),
    } : null,
  };
}

function InvoiceFields({ accounts, departments, draft }: {
  accounts: Account[]; departments: Department[]; draft?: InvoiceDraft;
}) {
  const edit = draft?.edit;
  const tax = edit?.tax;
  const [includeTax, setIncludeTax] = useState(Boolean(tax));
  return <>
    <Field id="counterparty" label="Customer" initial={draft?.counterparty} />
    <Field id="reference" label="Invoice reference" initial={draft?.reference} />
    <div className="grid gap-4 sm:grid-cols-2">
      <Field id="date" label="Document date" type="date" initial={draft?.date ?? today()} />
      <Field id="due" label="Due date" type="date" initial={draft?.due ?? today()} />
      <Field id="amount" label="Subtotal before tax (USD)" initial={edit ? dollars(edit.subtotalCents) : undefined} />
      <DepartmentField id="department" departments={departments} initial={edit?.department ?? undefined} />
      <AccountField id="account" choices={accounts.filter(row => row.kind === "income" && !row.bank_account)} initial={edit?.account} />
    </div>
    <Label htmlFor="include-tax" className="min-h-11 w-fit">
      <Checkbox id="include-tax" name="include-tax" checked={includeTax} onCheckedChange={value => setIncludeTax(value === true)} /> Record sales tax from billing provider
    </Label>
    {includeTax && <div className="grid gap-4 sm:grid-cols-2">
      <Field id="tax-jurisdiction" label="Source jurisdiction" initial={tax?.jurisdiction} />
      <Field id="tax-reference" label="Billing provider reference" initial={tax?.reference} />
      <Field id="taxable" label="Taxable subtotal (USD)" initial={tax ? dollars(tax.taxableCents) : undefined} />
      <Field id="tax-charged" label="Tax charged (USD)" initial={tax ? dollars(tax.chargedCents) : undefined} />
    </div>}
  </>;
}

export function InvoiceEntry({ accounts, departments, load, refresh }: EntryProps) {
  const [id, setId] = useState("");
  const [savedId, setSavedId] = useState("");
  return <WorkspaceForm key={savedId} label="Save invoice draft" onSubmit={async data => {
    const itemId = id || crypto.randomUUID();
    setId(itemId);
    await load("open-item", { ...invoiceFormData(data), kind: "receivable", id: itemId });
    setId("");
    await refresh();
    setSavedId(itemId);
  }}>
    {savedId && <div>
      <p role="status" className="text-sm">Draft saved and pending review. Ask a separate reviewer to post the journal.</p>
      <a href="?view=receivables" className="inline-flex min-h-11 w-fit items-center underline">Find invoice drafts in Receivables</a>
    </div>}
    <InvoiceFields accounts={accounts} departments={departments} />
  </WorkspaceForm>;
}

export function BillEntry({ accounts, departments, suppliers, load, refresh }: EntryProps & { suppliers: Supplier[] }) {
  const id = useRef("");
  const nextLine = useRef(1);
  const [lines, setLines] = useState([0]);
  const [savedId, setSavedId] = useState("");
  const [supplier, setSupplier] = useState("");
  const [dueMethod, setDueMethod] = useState("date");
  const supplierChoice = supplier || (suppliers.length ? "" : "new");
  const expenses = accounts.filter(account => account.kind === "expense" && !account.bank_account);
  return <WorkspaceForm key={savedId} label="Save bill draft" onSubmit={async data => {
    const billId = id.current ||= crypto.randomUUID();
    await load("open-item", {
      id: billId, kind: "payable", reference: data.get("bill-reference"),
      ...(supplierChoice === "new" ? { counterparty: data.get("supplier-name") } : { supplierId: supplierChoice }),
      invoiceDate: data.get("invoice-date"), postingDate: data.get("posting-date"),
      ...(dueMethod === "terms" ? { termsDays: Number(data.get("terms-days")) } : { due: data.get("due") }),
      lines: lines.map(line => ({
        account: data.get(`account-${line}`), amount: data.get(`amount-${line}`),
        department: data.get(`department-${line}`) === "all" ? null : data.get(`department-${line}`),
      })),
      reportingVendor: data.get("reporting-vendor") === "on",
    });
    await refresh();
    id.current = "";
    nextLine.current = 1;
    setLines([0]);
    setSupplier("");
    setDueMethod("date");
    setSavedId(billId);
  }}>
    {savedId && <div>
      <p role="status" className="text-sm">Draft saved and pending review. Ask a separate reviewer to post the journal.</p>
      <JournalLink id={savedId}>Open bill journal</JournalLink>
    </div>}
    <div className="grid min-w-0 gap-2">
      <Label htmlFor="bill-supplier">Supplier</Label>
      <Select name="supplier" required value={supplierChoice} onValueChange={setSupplier}>
        <SelectTrigger id="bill-supplier" className="min-h-11 w-full"><SelectValue placeholder="Choose supplier" /></SelectTrigger>
        <SelectContent>
          <SelectItem value="new" className="min-h-11">Add new supplier</SelectItem>
          {suppliers.map(item => <SelectItem key={item.id} value={item.id} className="min-h-11">{item.name}</SelectItem>)}
        </SelectContent>
      </Select>
    </div>
    {supplierChoice === "new" && <Field id="supplier-name" label="New supplier name" />}
    <Field id="bill-reference" label="Bill reference" />
    <div className="grid gap-4 sm:grid-cols-2">
      <Field id="invoice-date" label="Invoice date" type="date" initial={today()} />
      <Field id="posting-date" label="GL posting date" type="date" initial={today()} />
      <div className="grid gap-2">
        <Label htmlFor="due-method">Due date method</Label>
        <Select value={dueMethod} onValueChange={setDueMethod}>
          <SelectTrigger id="due-method" className="min-h-11 w-full"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="date" className="min-h-11">Enter due date</SelectItem>
            <SelectItem value="terms" className="min-h-11">Use payment terms</SelectItem>
          </SelectContent>
        </Select>
      </div>
      {dueMethod === "terms" ? <div className="grid gap-2">
        <Label htmlFor="terms-days">Days after invoice date</Label>
        <Input id="terms-days" name="terms-days" type="number" min={0} max={365} step={1} required defaultValue={30} className="min-h-11" />
      </div> : <Field id="due" label="Due date" type="date" initial={today()} />}
    </div>
    <fieldset className="grid min-w-0 gap-3">
      <legend className="mb-2 text-sm font-semibold">Expense lines</legend>
      {lines.map((line, index) => <fieldset key={line} className="grid min-w-0 gap-3 rounded-md border p-3 sm:grid-cols-2">
        <legend className="px-1 text-sm">Line {index + 1}</legend>
        <AccountField id={`account-${line}`} choices={expenses} />
        <Field id={`amount-${line}`} label="Amount (USD)" />
        <DepartmentField id={`department-${line}`} departments={departments} emptyLabel="Unassigned" />
        {lines.length > 1 && <Button type="button" variant="outline" className="min-h-11 w-fit self-end"
          aria-label={`Remove expense line ${index + 1}`} onClick={() => setLines(current => current.filter(value => value !== line))}>Remove</Button>}
      </fieldset>)}
      {lines.length < 99 && <Button type="button" variant="outline" className="min-h-11 w-fit" onClick={() => {
        const line = nextLine.current++;
        setLines(current => [...current, line]);
      }}>Add expense line</Button>}
    </fieldset>
    <Label htmlFor="reporting-vendor" className="min-h-11 w-fit">
      <Checkbox id="reporting-vendor" name="reporting-vendor" /> Include in contractor payment review
    </Label>
  </WorkspaceForm>;
}

export function InvoiceDrafts({ accounts, departments, load, refresh }: {
  accounts: Account[]; departments: Department[]; load: Load; refresh: () => Promise<void>;
}) {
  const [drafts, setDrafts] = useState<InvoiceDraft[]>();
  const [error, setError] = useState("");
  const [saved, setSaved] = useState("");
  const [selected, setSelected] = useState<InvoiceDraft>();
  const [reload, setReload] = useState(0);
  const heading = useRef<HTMLHeadingElement>(null);
  const editor = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    let active = true;
    void load<InvoiceDraft[]>("invoice-drafts").then(rows => {
      if (active) setDrafts(rows);
    }).catch((cause: Error) => {
      if (active) setError(cause.message);
    });
    return () => { active = false; };
  }, [load, reload]);
  useEffect(() => {
    if (selected) editor.current?.focus();
  }, [selected]);

  function reloadDrafts() {
    setDrafts(undefined);
    setError("");
    setReload(value => value + 1);
  }
  function closeEditor() {
    setSelected(undefined);
    reloadDrafts();
    heading.current?.focus();
  }

  return <section className="grid min-w-0 gap-3" aria-labelledby="invoice-drafts-heading">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 id="invoice-drafts-heading" ref={heading} tabIndex={-1} className="text-lg font-semibold scroll-m-4">Invoice drafts</h2>
      <a href="?view=new-invoice" className="inline-flex min-h-11 w-fit items-center underline">New invoice</a>
    </div>
    {saved && <p role="status" className="text-sm">{saved}</p>}
    {error ? <div>
      <p role="alert" className="text-sm text-destructive">{error}</p>
      <Button variant="outline" className="min-h-11 w-fit" onClick={reloadDrafts}>Retry loading drafts</Button>
    </div> : !drafts ? <p role="status" className="text-sm">Loading invoice drafts…</p>
      : !drafts.length ? <p className="text-sm text-muted-foreground">No invoices awaiting review.</p>
        : <ul className="grid divide-y">{drafts.map(draft => <li key={draft.id} className="flex flex-wrap items-center justify-between gap-2 py-3">
          <div className="min-w-0">
            <p className="font-medium wrap-anywhere">{draft.reference} · {draft.counterparty}</p>
            <p className="text-sm text-muted-foreground">Dated {draft.date} · Due {draft.due}</p>
            {draft.restriction && <p className="text-sm text-muted-foreground">{draft.restriction}</p>}
          </div>
          {draft.edit && <Button variant="outline" className="min-h-11" disabled={Boolean(selected)} onClick={() => {
            setSaved("");
            setSelected(draft);
          }}>Edit draft<span className="sr-only"> {draft.reference}</span></Button>}
        </li>)}</ul>}
    {selected?.edit && <section className="grid min-w-0 gap-4 border-t pt-4" aria-labelledby="edit-invoice-heading">
      <h3 id="edit-invoice-heading" ref={editor} tabIndex={-1} className="text-base font-semibold scroll-m-4 wrap-anywhere">Edit invoice draft {selected.reference}</h3>
      <WorkspaceForm key={selected.id} label="Save invoice changes" onCancel={closeEditor} onSubmit={async data => {
        const reference = String(data.get("reference")).trim();
        await load("invoice-draft-update", { ...invoiceFormData(data), id: selected.id, revision: selected.edit?.revision });
        closeEditor();
        setSaved(`Invoice ${reference} updated. A different reviewer must post it.`);
        await refresh().catch(() => setSaved(`Invoice ${reference} updated. Reload the workspace to refresh the journal list.`));
      }}>
        <InvoiceFields accounts={accounts} departments={departments} draft={selected} />
      </WorkspaceForm>
    </section>}
  </section>;
}

function BatchAch({ items, accounts, kind, date, load, money, refresh }: {
  items: Item[]; accounts: Account[]; kind: Item["kind"]; date: string;
  load: Load; money: (cents: string) => string; refresh: () => Promise<void>;
}) {
  const [party, setParty] = useState("");
  const [allocations, setAllocations] = useState<Record<string, string>>({});
  const [reference, setReference] = useState("");
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const retryId = useRef("");
  const parties = new Set<string>();
  const seen = new Set<string>();
  for (const item of items) {
    if (seen.has(item.counterparty)) parties.add(item.counterparty);
    seen.add(item.counterparty);
  }
  if (!parties.size) return null;
  const choices = items.filter(item => item.counterparty === party);
  const entered = choices.filter(item => allocations[item.id]?.trim())
    .map(item => ({ item: item.id, amount: allocations[item.id].trim() }));
  const validAmounts = entered.every(({ amount }) => /^\d{1,12}(\.\d{1,2})?$/.test(amount));
  const total = validAmounts ? entered.reduce((sum, { amount }) => {
    const [whole, fraction = ""] = amount.split(".");
    return sum + BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0"));
  }, 0n) : undefined;
  const customer = kind === "receivable";
  const validCount = entered.length >= 2 && entered.length <= 20;
  async function refreshJournals() {
    setRefreshing(true);
    try {
      await refresh();
      setRefreshFailed(false);
    } catch {
      setRefreshFailed(true);
    } finally {
      setRefreshing(false);
    }
  }
  return <details className="grid min-w-0 gap-4 rounded-md border p-4">
    <summary className="min-h-11 cursor-pointer py-2 font-medium">Record batch ACH</summary>
    <WorkspaceForm label="Save ACH draft" disabled={!validCount || total === undefined || refreshFailed || refreshing} onSubmit={async data => {
      retryId.current ||= crypto.randomUUID();
      const saved = await load<{ id: string }>("batch-ach", {
        id: retryId.current, date: data.get("batch-ach-date"), account: data.get("batch-ach-account"), allocations: entered,
      });
      retryId.current = "";
      setReference(saved.id);
      setAllocations({});
      await refreshJournals();
    }}>
      <div className="grid gap-2">
        <Label htmlFor="batch-ach-party">{customer ? "Customer" : "Supplier"}</Label>
        <Select value={party} onValueChange={value => { setParty(value); setAllocations({}); setReference(""); }}>
          <SelectTrigger id="batch-ach-party" className="min-h-11 w-full"><SelectValue placeholder="Select a counterparty" /></SelectTrigger>
          <SelectContent>{[...parties].sort().map(name => <SelectItem key={name} value={name} className="min-h-11">{name}</SelectItem>)}</SelectContent>
        </Select>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field id="batch-ach-date" label="ACH date" type="date" initial={date} />
        <AccountField id="batch-ach-account" choices={accounts.filter(row => row.kind === "asset" && row.bank_account)} />
      </div>
      {choices.length > 0 && <fieldset className="grid min-w-0 gap-3">
        <legend>Allocations in USD</legend>
        {choices.map(item => <div key={item.id} className="grid min-w-0 gap-2">
          <Label className="block wrap-anywhere" htmlFor={"allocation-" + item.id}>{item.reference} · {money(item.outstanding_cents)} outstanding</Label>
          <Input id={"allocation-" + item.id} className="min-h-11" inputMode="decimal" maxLength={15}
            value={allocations[item.id] ?? ""}
            onChange={event => setAllocations({ ...allocations, [item.id]: event.target.value })} />
        </div>)}
      </fieldset>}
      {party && !validCount && <p className="text-sm text-muted-foreground">Enter amounts for 2–20 {customer ? "invoices" : "bills"}.</p>}
      <p className="text-sm">{total === undefined ? "Enter exact amounts with up to two decimal places." : "ACH total " + money(String(total))}</p>
    </WorkspaceForm>
    {reference && <><p role="status" className="text-sm">ACH draft saved. A reviewer must post it.</p>
      <JournalLink id={reference}>Open ACH draft</JournalLink></>}
    {refreshFailed && <div className="grid gap-2">
      <p role="alert" className="text-sm">The journal list could not refresh.</p>
      <Button type="button" variant="outline" className="min-h-11 w-fit" disabled={refreshing} onClick={refreshJournals}>Retry journal refresh</Button>
    </div>}
  </details>;
}

function ReceiptDraft({ receipt, invoices, accounts, date, load, refresh, money }: {
  receipt?: ReceivablesTieOut["receipts"][number]; invoices?: Item[]; accounts: Account[];
  date: string; load: Load; refresh: () => Promise<void>; money: (cents: string) => string;
}) {
  const retryId = useRef("");
  const [saved, setSaved] = useState("");
  const [formVersion, setFormVersion] = useState(0);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const prefix = receipt ? "allocate-" + receipt.id : "customer-receipt";
  async function refreshJournals() {
    setRefreshing(true);
    try {
      await refresh();
      setRefreshFailed(false);
    } catch {
      setRefreshFailed(true);
    } finally {
      setRefreshing(false);
    }
  }
  return <details className="grid min-w-0 rounded-md border p-3">
    <summary className="min-h-11 cursor-pointer py-2 font-medium">
      {receipt ? "Apply receipt" : "Record customer receipt"}
    </summary>
    <div className="grid min-w-0 gap-3 pt-3">
      <WorkspaceForm key={formVersion} disabled={Boolean(saved)} label={receipt ? "Save allocation draft" : "Save receipt draft"} onSubmit={async data => {
        retryId.current ||= crypto.randomUUID();
        const input = { id: retryId.current, date: data.get(prefix + "-date"), amount: data.get(prefix + "-amount") };
        await load(receipt ? "receipt-allocation" : "customer-receipt", receipt ? {
          ...input, receipt: receipt.id, invoice: data.get(prefix + "-invoice"),
        } : {
          ...input, counterparty: data.get(prefix + "-customer"), reference: data.get(prefix + "-reference"),
          account: data.get(prefix + "-account"),
        });
        setSaved(input.id);
        await refreshJournals();
      }}>
        {receipt ? <div className="grid min-w-0 gap-2">
          <Label htmlFor={prefix + "-invoice"}>Invoice</Label>
          <Select name={prefix + "-invoice"} required>
            <SelectTrigger id={prefix + "-invoice"} className="min-h-11 w-full"><SelectValue placeholder="Choose invoice" /></SelectTrigger>
            <SelectContent>{invoices?.map(invoice => <SelectItem key={invoice.id} value={invoice.id} className="min-h-11 wrap-anywhere">
              {invoice.reference} · {money(invoice.outstanding_cents)} open
            </SelectItem>)}</SelectContent>
          </Select>
        </div> : <div className="grid min-w-0 gap-4 sm:grid-cols-2">
          <Field id={prefix + "-customer"} label="Customer name" hint="Use the same customer name as on the invoice." />
          <Field id={prefix + "-reference"} label="Receipt reference" />
          <AccountField id={prefix + "-account"} choices={accounts.filter(row => row.kind === "asset" && row.bank_account)} />
        </div>}
        <div className="grid min-w-0 gap-4 sm:grid-cols-2">
          <Field id={prefix + "-date"} label={receipt ? "Allocation date" : "Receipt date"} type="date" initial={date} />
          <Field id={prefix + "-amount"} label="Amount (USD)" />
        </div>
      </WorkspaceForm>
      {saved && <div className="grid gap-2">
        <p role="status" className="text-sm">Draft saved. A reviewer must post it.</p>
        <JournalLink id={saved}>Open {receipt ? "allocation" : "receipt"} draft</JournalLink>
        {refreshFailed && <div className="grid gap-2">
          <p role="alert" className="text-sm">The journal list could not refresh.</p>
          <Button type="button" variant="outline" className="min-h-11 w-fit" disabled={refreshing} onClick={refreshJournals}>Retry journal refresh</Button>
        </div>}
        <Button type="button" variant="outline" className="min-h-11 w-fit" disabled={refreshing} onClick={() => {
          retryId.current = "";
          setSaved("");
          setRefreshFailed(false);
          setFormVersion(version => version + 1);
        }}>Start another {receipt ? "allocation" : "receipt"}</Button>
      </div>}
    </div>
  </details>;
}

function TieOutActivity({ rows, money }: {
  rows: ReceivablesTieOut["activity"]; money: (cents: string) => string;
}) {
  return <ul className="grid min-w-0 divide-y">{rows.map(row => <li key={row.id + ":" + row.code} className="min-w-0 py-2">
    <JournalLink id={row.id}>{row.memo}</JournalLink>
    <p className="text-sm text-muted-foreground wrap-anywhere">{row.date} · Account {row.code} · Expected {money(row.expected)} · Ledger {money(row.ledger)} · Difference {money(row.difference)}</p>
    {!row.hasPosting && <p className="text-sm">Missing ledger posting</p>}
    {!row.hasExpected && <p className="text-sm">No matching receivables record</p>}
  </li>)}</ul>;
}

function TieOut({ report, invoices, accounts, load, refresh, money }: {
  report: ReceivablesTieOut; invoices: Item[]; accounts: Account[];
  load: Load; refresh: () => Promise<void>; money: (cents: string) => string;
}) {
  const discrepancies = report.activity.filter(row => row.difference !== "0" || !row.hasExpected || !row.hasPosting);
  const remaining = report.receipts.filter(receipt => receipt.remaining !== "0");
  return <section className="grid min-w-0 gap-3 border-t pt-4" aria-labelledby="receivables-tie-out-heading">
    <h2 id="receivables-tie-out-heading" className="text-lg">Receivables tie-out</h2>
    <p className="text-sm text-muted-foreground">As of {report.date}</p>
    <ul className="grid min-w-0 gap-3 sm:grid-cols-2">{report.accounts.map(account => <li className="min-w-0 rounded-md border p-3" key={account.code}>
      <h3 className="text-sm font-medium wrap-anywhere">{account.code} · {account.name}</h3>
      <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-2 gap-y-1 pt-2 text-sm tabular-nums">
        <dt>{account.code === "1100" ? "Open invoices" : "Unapplied receipts"}</dt><dd>{money(account.balance)}</dd>
        <dt>Ledger balance</dt><dd>{money(account.ledger)}</dd>
        <dt>Difference</dt><dd>{money(account.difference)}</dd>
      </dl>
    </li>)}</ul>
    <p className="text-sm">{discrepancies.length ? "Unresolved posting differences" : "Both balances match their ledger accounts."}</p>
    {discrepancies.length > 0 && <TieOutActivity rows={discrepancies} money={money} />}
    {remaining.length === 0 ? <p className="text-sm text-muted-foreground">No unapplied receipts as of this date.</p> :
      <ul className="grid min-w-0 divide-y" aria-label="Unapplied customer receipts">{remaining.map(receipt => {
        const choices = invoices.filter(invoice => invoice.counterparty === receipt.counterparty);
        return <li key={receipt.id} className="grid min-w-0 gap-2 py-3">
          <JournalLink id={receipt.id}>{receipt.reference} · {receipt.counterparty}</JournalLink>
          <p className="text-sm tabular-nums">{money(receipt.remaining)} unapplied</p>
          {BigInt(receipt.remaining) > 0n && (choices.length
            ? <ReceiptDraft receipt={receipt} invoices={choices} accounts={accounts} date={today()} load={load} refresh={refresh} money={money} />
            : <p className="text-sm text-muted-foreground">No open invoices for this customer as of this date.</p>)}
        </li>;
      })}</ul>}
    {report.activity.length > 0 && <details className="min-w-0">
      <summary className="min-h-11 cursor-pointer py-2 font-medium">Ledger activity</summary>
      <TieOutActivity rows={report.activity} money={money} />
    </details>}
  </section>;
}

export function Aging({ kind, accounts, departments, load, refresh, money }: EntryProps & {
  kind: Item["kind"]; money: (cents: string) => string;
}) {
  const [aging, setAging] = useState<{ rows: Item[]; tieOut?: ReceivablesTieOut; date: string }>();
  const [selected, setSelected] = useState<Item>();
  const trigger = useRef<HTMLButtonElement | null>(null);
  const heading = useRef<HTMLHeadingElement | null>(null);
  useEffect(() => {
    if (selected) heading.current?.focus();
  }, [selected]);
  function closeSettlement() {
    setSelected(undefined);
    requestAnimationFrame(() => trigger.current?.focus());
  }
  const [mode, setMode] = useState<"payment" | "credit" | "card">("payment");
  const [settlementAccount, setSettlementAccount] = useState("");
  const creditDepartments = mode === "credit" && kind === "payable"
    ? selected?.credit_departments?.[settlementAccount] ?? [] : [];
  const [id, setId] = useState("");
  const clearingAccounts = accounts.filter(row => row.kind === "asset" && !row.bank_account && row.code !== "1100");
  async function read(asOf: string) {
    const query = "?date=" + encodeURIComponent(asOf);
    const tieOut = kind === "receivable" ? await load<ReceivablesTieOut>("receivables-tie-out" + query) : undefined;
    const all = tieOut?.items ?? await load<Item[]>("open-items" + query);
    const rows = all.filter(row => row.kind === kind && (row.posted ? BigInt(row.outstanding_cents) > 0n : kind === "payable"));
    setAging({ rows, tieOut, date: asOf });
  }
  const { rows, tieOut, date = "" } = aging ?? {};
  const posted = rows?.filter(row => row.posted);
  const total = posted?.reduce((sum, row) => sum + BigInt(row.outstanding_cents), 0n);
  const overdue = posted?.filter(row => row.days_to_due < 0).reduce((sum, row) => sum + BigInt(row.outstanding_cents), 0n);
  return <div className="grid min-w-0 gap-5">
    <WorkspaceForm label="Show aging" onSubmit={async data => {
      setSelected(undefined);
      await read(String(data.get("as-of")));
    }}>
      <Field id="as-of" label="As of" type="date" initial={today()} />
    </WorkspaceForm>
    {kind === "receivable" && <ReceiptDraft accounts={accounts} date={today()} load={load} refresh={refresh} money={money} />}
    {rows && <section className="grid min-w-0 gap-3" aria-label="Aging results">
      <p className="text-sm">As of {date} · Outstanding {money(String(total))} · Overdue {money(String(overdue))}</p>
      <BatchAch items={posted ?? []} accounts={accounts} kind={kind} date={date} load={load} money={money} refresh={refresh} />
      {!rows.length ? <p className="text-sm text-muted-foreground">No open items as of this date.</p> :
        <ul className="grid divide-y">{rows.map(row => <li key={row.id} className="flex flex-wrap items-center justify-between gap-2 py-3">
          <div className="min-w-0">
            <p className="font-medium wrap-anywhere">{row.counterparty} · {row.reference}</p>
            {row.invoice_on && <p className="text-sm text-muted-foreground">
              Invoice {row.invoice_on} · GL date {row.posting_on}
              {row.posted && row.age_days !== null && row.age_days >= 0 && ` · Age ${row.age_days} ${row.age_days === 1 ? "day" : "days"}`}
            </p>}
            <p className="text-sm text-muted-foreground">{row.posted ? `Posted · Due ${row.due_on} · ${money(row.outstanding_cents)} outstanding` :
              "Pending review · A separate reviewer must post the journal."}</p>
            {kind === "payable" && <JournalLink id={row.id}>Open bill journal</JournalLink>}
            {kind === "receivable" && row.posted && <p className="text-sm text-muted-foreground">{postedInvoiceGuidance(row.tax_bearing)}</p>}
          </div>
          {row.posted && <Button variant="outline" className="min-h-11" onClick={event => {
            trigger.current = event.currentTarget;
            setId("");
            setSettlementAccount("");
            setMode("payment");
            setSelected(row);
          }}>Record settlement</Button>}
        </li>)}</ul>}
    </section>}
    {tieOut && <TieOut report={tieOut} invoices={posted ?? []} accounts={accounts} load={load} refresh={refresh} money={money} />}
    {selected && <section className="grid gap-4 border-t pt-5" aria-labelledby="settlement-heading">
      <h2 id="settlement-heading" className="text-lg scroll-m-4" tabIndex={-1} ref={heading}>{selected.reference} · {selected.counterparty}</h2>
      <WorkspaceForm key={selected.id} label="Save settlement draft" disabled={mode === "card" && !clearingAccounts.length} onSubmit={async data => {
        const settlementId = id || crypto.randomUUID();
        setId(settlementId);
        const department = data.get("department");
        await load("settlement", {
          kind: mode === "card" ? "payment" : mode, item: selected.id, id: settlementId,
          date: data.get("settlement-date"), amount: data.get("settlement-amount"),
          account: data.get("settlement-account"), method: mode === "card" ? "card" : data.get("method"),
          ...(department !== null ? { department: department === "unassigned" ? null : department } : {}),
        });
        setId("");
        await Promise.all([refresh(), read(date)]);
        closeSettlement();
      }}>
        <div className="grid gap-2">
          <Label htmlFor="settlement-kind">Settlement type</Label>
          <Select value={mode} onValueChange={value => {
            setSettlementAccount("");
            setMode(value === "credit" || value === "card" ? value : "payment");
          }}>
            <SelectTrigger id="settlement-kind" className="min-h-11 w-full"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="payment">Payment</SelectItem>
              {kind === "receivable" && <SelectItem value="card">Card payment to clearing</SelectItem>}
              <SelectItem value="credit">Credit</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field id="settlement-date" label="Settlement date" type="date" initial={today()} />
          <Field id="settlement-amount" label="Amount (USD)" />
          <AccountField key={mode} id="settlement-account" onValueChange={setSettlementAccount} label={mode === "card" ? "Card clearing account" : "Account"}
            choices={mode === "card" ? clearingAccounts : accounts.filter(row =>
              mode === "payment" ? row.bank_account : row.kind === (kind === "receivable" ? "income" : "expense"))} />
          {creditDepartments.length > 1 && <div className="grid min-w-0 gap-2">
            <Label htmlFor="credit-department">Credit department</Label>
            <Select key={settlementAccount} name="department" required>
              <SelectTrigger id="credit-department" className="min-h-11 w-full"><SelectValue placeholder="Choose department" /></SelectTrigger>
              <SelectContent>
                {creditDepartments.map(code => <SelectItem key={code ?? "unassigned"} value={code ?? "unassigned"} className="min-h-11">
                  {departmentLabel(code, departments)}
                </SelectItem>)}
              </SelectContent>
            </Select>
          </div>}
        </div>
        {mode === "card" && !clearingAccounts.length && <p className="text-sm text-muted-foreground">
          Ask a controller to add a non-bank asset account for card clearing.
        </p>}
        {selected.reporting_vendor && mode === "payment" && <div className="grid gap-2">
          <Label htmlFor="method">Payment method</Label>
          <Select name="method" required>
            <SelectTrigger id="method" className="min-h-11 w-full"><SelectValue placeholder="Choose payment method" /></SelectTrigger>
            <SelectContent>{[["ach","ACH"],["check","Check"],["card","Card"],["third-party","Payment network"],["other","Other"]].map(([value,label]) =>
              <SelectItem key={value} value={value}>{label}</SelectItem>)}</SelectContent>
          </Select>
        </div>}
      </WorkspaceForm>
      <Button className="min-h-11 w-fit" variant="outline" onClick={closeSettlement}>Cancel settlement</Button>
    </section>}
  </div>;
}
