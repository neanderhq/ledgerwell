"use client";

import { type ReactNode, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { DepartmentField, type Department } from "./departments";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Field, WorkspaceForm } from "./forms";

import type { ReceivablesTieOut } from "@/server/customer-receipts";

type Load = <T>(action: string, input?: Record<string, unknown>) => Promise<T>;
type Account = { code: string; name: string; kind: string; bank_account: boolean };
type Item = {
  id: string; kind: "receivable" | "payable"; counterparty: string; reference: string;
  due_on: string; amount_cents: string; outstanding_cents: string; days_to_due: number; posted: boolean; reporting_vendor: boolean;
};
const today = () => new Date().toISOString().slice(0, 10);

export function JournalLink({ id, children }: { id: string; children: ReactNode }) {
  const href = "#journals/" + id;
  return <a className="inline-flex min-h-11 w-fit max-w-full items-center wrap-anywhere underline" href={href} onClick={event => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || window.location.hash !== href) return;
    window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  }}>{children}</a>;
}

function AccountField({ id, choices }: { id: string; choices: Account[] }) {
  return <div className="grid gap-2">
    <Label htmlFor={id}>Account</Label>
    <Select name={id} required>
      <SelectTrigger id={id} className="min-h-11 w-full"><SelectValue placeholder="Choose account" /></SelectTrigger>
      <SelectContent>{choices.map(account => <SelectItem key={account.code} value={account.code} className="min-h-11">{account.code} · {account.name}</SelectItem>)}</SelectContent>
    </Select>
  </div>;
}

export function OpenItemEntry({ kind, accounts, departments, load, refresh }: { kind: Item["kind"]; accounts: Account[]; departments: Department[]; load: Load; refresh: () => Promise<void> }) {
  const [id, setId] = useState("");
  const [saved, setSaved] = useState(0);
  const [includeTax, setIncludeTax] = useState(false);
  const receivable = kind === "receivable";
  const document = receivable ? "invoice" : "bill";
  return <WorkspaceForm key={saved} label={`Save ${document} draft`} onSubmit={async data => {
    const itemId = id || crypto.randomUUID();
    setId(itemId);
    await load("open-item", {
      ...Object.fromEntries(data), kind, id: itemId,
      department: data.get("department") === "all" ? null : data.get("department"),
      reportingVendor: data.get("reporting-vendor") === "on",
      tax: includeTax ? {
        jurisdiction: data.get("tax-jurisdiction"), reference: data.get("tax-reference"),
        taxable: data.get("taxable"), charged: data.get("tax-charged"),
      } : null,
    });
    setId("");
    setIncludeTax(false);
    await refresh();
    setSaved(index => index + 1);
  }}>
    {saved > 0 && <p role="status" className="text-sm">Draft saved. It will appear in aging after a reviewer posts the journal.</p>}
    <Field id="counterparty" label={receivable ? "Customer" : "Supplier"} />
    <Field id="reference" label={receivable ? "Invoice reference" : "Bill reference"} />
    <div className="grid gap-4 sm:grid-cols-2">
      <Field id="date" label="Document date" type="date" initial={today()} />
      <Field id="due" label="Due date" type="date" initial={today()} />
      <Field id="amount" label={receivable ? "Subtotal before tax (USD)" : "Amount (USD)"} />
      <DepartmentField id="department" departments={departments} />
      <AccountField id="account" choices={accounts.filter(row => row.kind === (receivable ? "income" : "expense") && !row.bank_account)} />
    </div>
    {receivable ? <>
      <Label htmlFor="include-tax" className="min-h-11 w-fit">
        <Checkbox id="include-tax" checked={includeTax} onCheckedChange={value => setIncludeTax(value === true)} /> Record sales tax from billing provider
      </Label>
      {includeTax && <div className="grid gap-4 sm:grid-cols-2">
        <Field id="tax-jurisdiction" label="Source jurisdiction" />
        <Field id="tax-reference" label="Billing provider reference" />
        <Field id="taxable" label="Taxable subtotal (USD)" />
        <Field id="tax-charged" label="Tax charged (USD)" />
      </div>}
    </> : <Label htmlFor="reporting-vendor" className="min-h-11 w-fit">
      <Checkbox id="reporting-vendor" name="reporting-vendor" /> Include in contractor payment review
    </Label>}
  </WorkspaceForm>;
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

export function Aging({ kind, accounts, load, refresh, money }: {
  kind: Item["kind"]; accounts: Account[]; load: Load; refresh: () => Promise<void>; money: (cents: string) => string;
}) {
  const [rows, setRows] = useState<Item[]>();
  const [tieOut, setTieOut] = useState<ReceivablesTieOut>();
  const [date, setDate] = useState("");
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
  const [mode, setMode] = useState<"payment" | "credit">("payment");
  const [id, setId] = useState("");
  async function read(asOf: string) {
    const query = "?date=" + encodeURIComponent(asOf);
    const [all, report] = await Promise.all([
      load<Item[]>("open-items" + query),
      kind === "receivable" ? load<ReceivablesTieOut>("receivables-tie-out" + query) : undefined,
    ]);
    setTieOut(report);
    setRows(all.filter(row => row.kind === kind && (!row.posted || BigInt(row.outstanding_cents) > 0n)));
    setDate(asOf);
  }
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
            <p className="text-sm text-muted-foreground">{row.posted ? `Due ${row.due_on} · ${money(row.outstanding_cents)} outstanding` : "Draft awaiting review"}</p>
          </div>
          {row.posted && <Button variant="outline" className="min-h-11" onClick={event => { trigger.current = event.currentTarget; setId(""); setSelected(row); }}>Record settlement</Button>}
        </li>)}</ul>}
    </section>}
    {tieOut && <TieOut report={tieOut} invoices={posted ?? []} accounts={accounts} load={load} refresh={refresh} money={money} />}
    {selected && <section className="grid gap-4 border-t pt-5" aria-labelledby="settlement-heading">
      <h2 id="settlement-heading" className="text-lg scroll-m-4" tabIndex={-1} ref={heading}>{selected.reference} · {selected.counterparty}</h2>
      <WorkspaceForm key={selected.id} label="Save settlement draft" onSubmit={async data => {
        const settlementId = id || crypto.randomUUID();
        setId(settlementId);
        await load("settlement", { ...Object.fromEntries(data), kind: mode, item: selected.id, id: settlementId });
        setId("");
        await Promise.all([refresh(), read(date)]);
        closeSettlement();
      }}>
        <div className="grid gap-2">
          <Label htmlFor="settlement-kind">Settlement type</Label>
          <Select value={mode} onValueChange={value => setMode(value === "credit" ? "credit" : "payment")}>
            <SelectTrigger id="settlement-kind" className="min-h-11 w-full"><SelectValue /></SelectTrigger>
            <SelectContent><SelectItem value="payment">Payment</SelectItem><SelectItem value="credit">Credit</SelectItem></SelectContent>
          </Select>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field id="date" label="Settlement date" type="date" initial={today()} />
          <Field id="amount" label="Amount (USD)" />
          <AccountField key={mode} id="account" choices={accounts.filter(row => mode === "payment" ? row.bank_account : row.kind === (kind === "receivable" ? "income" : "expense"))} />
        </div>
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
