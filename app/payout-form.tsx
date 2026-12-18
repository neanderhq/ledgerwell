"use client";

import { useEffect, useId, useState } from "react";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { WorkspaceForm } from "./forms";

type Load = <T>(action: string, body?: Record<string, unknown>) => Promise<T>;
type JournalChoice = { id: string; line_no: number; memo: string; book_date: string };
export type PayoutSource = JournalChoice & { amount_cents: string; account?: string };
type Sources = { account: string; sources: PayoutSource[]; more: boolean };

function lineKey(line: JournalChoice) {
  return line.id + ":" + line.line_no;
}

function payoutTotals(sources: PayoutSource[], deposit: string) {
  let gross = 0n, fees = 0n;
  for (const source of sources) {
    const amount = BigInt(source.amount_cents);
    if (amount > 0n) gross += amount;
    else fees -= amount;
  }
  return { gross, fees, net: gross - fees, difference: BigInt(deposit) - (gross - fees) };
}

export function PayoutSummary({ sources, deposit, money }: {
  sources: PayoutSource[]; deposit: string; money: (value: string) => string;
}) {
  const { gross, fees, net, difference } = payoutTotals(sources, deposit);
  const totals = [
    ["Gross amount", gross], ["Processing fee", fees], ["Net payout", net], ["Difference", difference],
  ] as const;
  return <dl aria-label="Payout totals" className="grid grid-cols-2 gap-3 rounded-md border p-3 sm:grid-cols-4">
    {totals.map(([label, value]) => <div key={label}><dt className="text-sm text-muted-foreground">{label}</dt>
      <dd className="font-medium tabular-nums">{money(String(value))}</dd></div>)}
  </dl>;
}

export function PayoutForm({ choices, statement, reference, amount, revision, load, money, saved }: {
  choices: JournalChoice[]; statement: string; reference: string; amount: string; revision: number;
  load: Load; money: (value: string) => string; saved: () => Promise<void>;
}) {
  const id = useId();
  const [cashKey, setCashKey] = useState("");
  const [q, setQ] = useState("");
  const [selected, setSelected] = useState<PayoutSource[]>([]);
  const [loaded, setLoaded] = useState<{ key: string; data?: Sources; error?: string }>();
  const cash = choices.find(choice => lineKey(choice) === cashKey);
  const params = cash ? new URLSearchParams({
    id: statement, reference, journal: cash.id, line: String(cash.line_no), q,
  }).toString() : "";
  const result = loaded?.key === params ? loaded : undefined;
  const sales = selected.filter(source => BigInt(source.amount_cents) > 0n);
  const fees = selected.length - sales.length;
  const canSave = Boolean(cash && sales.length >= 1 && fees === 1 && payoutTotals(selected, amount).difference === 0n);

  useEffect(() => {
    if (!params) return;
    let current = true;
    load<Sources>("payout-sources?" + params).then(data => {
      if (current) setLoaded({ key: params, data });
    }, error => {
      if (current) setLoaded({ key: params, error: error instanceof Error ? error.message : "Could not load posted clearing lines." });
    });
    return () => { current = false; };
  }, [load, params]);

  function toggle(source: PayoutSource, checked: boolean) {
    setSelected(previous => checked ? [...previous, source] : previous.filter(item => lineKey(item) !== lineKey(source)));
  }

  return <WorkspaceForm label="Confirm grouped payout" disabled={!canSave} onSubmit={async () => {
    if (!canSave || !cash) return;
    await load("bank-match", {
      id: statement, reference, journal: cash.id, line: cash.line_no, matchRevision: revision,
      payoutSources: selected.map(({ id, line_no }) => ({ id, line_no })),
    });
    await saved();
  }}>
    <div className="grid gap-2">
      <Label htmlFor={id + "-deposit"}>Posted cash deposit</Label>
      <Select value={cashKey} onValueChange={value => {
        setCashKey(value); setSelected([]); setQ("");
      }}>
        <SelectTrigger id={id + "-deposit"} className="min-h-11 w-full"><SelectValue placeholder="Choose cash deposit" /></SelectTrigger>
        <SelectContent>{choices.map(choice => <SelectItem key={lineKey(choice)} value={lineKey(choice)}>
          {choice.book_date} · {choice.memo}
        </SelectItem>)}</SelectContent>
      </Select>
      {choices.length === 0 && <p className="text-sm text-muted-foreground">Post the net deposit against your card clearing account first.</p>}
    </div>
    {cash && <div className="grid gap-3">
      <Label htmlFor={id + "-search"}>Search posted clearing lines</Label>
      <Input type="search" id={id + "-search"} maxLength={120} value={q} onChange={event => setQ(event.target.value)} />
      {result?.error ? <p role="alert" className="text-sm text-destructive">{result.error}</p> :
        !result?.data ? <p role="status" className="text-sm">Loading clearing lines…</p> :
        <fieldset className="grid gap-2">
          <legend className="mb-2 text-sm font-medium">{result.data.account}</legend>
          <p className="text-sm text-muted-foreground">Choose one or more posted receipts or sales and one separately posted fee.</p>
          {result.data.more && <p className="text-sm text-muted-foreground">Showing the first 50 results. Search by journal memo to find other lines.</p>}
          {result.data.sources.length ? <ul className="max-h-64 divide-y overflow-auto rounded-md border">
            {result.data.sources.map(source => {
              const checked = selected.some(item => lineKey(item) === lineKey(source));
              const duplicate = selected.some(item => item.id === source.id && !checked);
              const secondFee = BigInt(source.amount_cents) < 0n && fees > 0 && !checked;
              return <li key={lineKey(source)} className="p-3">
                <Label className="flex min-w-0 items-start gap-3">
                  <Checkbox checked={checked} disabled={duplicate || secondFee || selected.length >= 50 && !checked}
                    onCheckedChange={value => toggle(source, value === true)} />
                  <span className="min-w-0 break-words">{source.memo}
                    <span className="block text-sm text-muted-foreground">{source.book_date} · {money(source.amount_cents)}</span>
                  </span>
                </Label>
              </li>;
            })}
          </ul> : <p className="text-sm text-muted-foreground">No available clearing lines match your search.</p>}
        </fieldset>}
      {!!selected.length && <ul className="text-sm" aria-label="Selected payout components">
        {selected.map(source => <li key={lineKey(source)} className="flex flex-wrap items-center gap-x-2 py-1">
          <span className="min-w-0 break-words">{source.memo} · {money(source.amount_cents)}</span>
          <button type="button" className="underline" onClick={() => toggle(source, false)} aria-label={"Remove " + source.memo}>Remove</button>
        </li>)}
      </ul>}
    </div>}
    <PayoutSummary sources={selected} deposit={amount} money={money} />
  </WorkspaceForm>;
}
