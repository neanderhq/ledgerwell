"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { DepartmentField, type Department } from "./departments";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Field, WorkspaceForm } from "./forms";

type Load = <T>(action: string, input?: Record<string, unknown>) => Promise<T>;
type Account = { code: string; name: string; kind: string; bank_account: boolean };
type Item = {
  id: string; kind: "receivable" | "payable"; counterparty: string; reference: string;
  due_on: string; amount_cents: string; outstanding_cents: string; days_to_due: number; posted: boolean; reporting_vendor: boolean;
};
const today = () => new Date().toISOString().slice(0, 10);

function AccountField({ id, choices }: { id: string; choices: Account[] }) {
  return <div className="grid gap-2">
    <Label htmlFor={id}>Account</Label>
    <Select name={id} required>
      <SelectTrigger id={id} className="min-h-11 w-full"><SelectValue placeholder="Choose account" /></SelectTrigger>
      <SelectContent>{choices.map(account => <SelectItem key={account.code} value={account.code}>{account.code} · {account.name}</SelectItem>)}</SelectContent>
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

export function Aging({ kind, accounts, load, refresh, money }: {
  kind: Item["kind"]; accounts: Account[]; load: Load; refresh: () => Promise<void>; money: (cents: string) => string;
}) {
  const [rows, setRows] = useState<Item[]>();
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
    const all = await load<Item[]>("open-items?date=" + encodeURIComponent(asOf));
    setRows(all.filter(row => row.kind === kind && (!row.posted || BigInt(row.outstanding_cents) > 0n)));
    setDate(asOf);
  }
  const posted = rows?.filter(row => row.posted);
  const total = posted?.reduce((sum, row) => sum + BigInt(row.outstanding_cents), 0n);
  const overdue = posted?.filter(row => row.days_to_due < 0).reduce((sum, row) => sum + BigInt(row.outstanding_cents), 0n);
  return <div className="grid gap-5">
    <WorkspaceForm label="Show aging" onSubmit={async data => {
      setSelected(undefined);
      await read(String(data.get("as-of")));
    }}>
      <Field id="as-of" label="As of" type="date" initial={today()} />
    </WorkspaceForm>
    {rows && <section className="grid gap-3" aria-label="Aging results">
      <p className="text-sm">As of {date} · Outstanding {money(String(total))} · Overdue {money(String(overdue))}</p>
      {!rows.length ? <p className="text-sm text-muted-foreground">No open items as of this date.</p> :
        <ul className="grid divide-y">{rows.map(row => <li key={row.id} className="flex flex-wrap items-center justify-between gap-2 py-3">
          <div>
            <p className="font-medium">{row.counterparty} · {row.reference}</p>
            <p className="text-sm text-muted-foreground">{row.posted ? `Due ${row.due_on} · ${money(row.outstanding_cents)} outstanding` : "Draft awaiting review"}</p>
          </div>
          {row.posted && <Button variant="outline" className="min-h-11" onClick={event => { trigger.current = event.currentTarget; setId(""); setSelected(row); }}>Record settlement</Button>}
        </li>)}</ul>}
    </section>}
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
