"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Field, spreadsheetText, WorkspaceForm } from "./forms";

type Load = <T>(action: string, input?: Record<string, unknown>) => Promise<T>;
type Sales = {
  start: string; end: string; sourceTax: string; ledgerMovement: string;
  rows: { jurisdiction: string; source_reference: string; reference: string; book_date: string; taxable_cents: string; amount_cents: string }[];
};
type Vendors = {
  year: string;
  rows: { counterparty: string; payment_method: string; paid_cents: string; payments: number }[];
};

function exportRows(filename: string, data: string[][]) {
  const csv = data.map(row => row.map(value => '"' + value.replaceAll('"','""') + '"').join(",")).join("\r\n");
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

export function TaxHandoff({ load, money }: { load: Load; money: (value: string) => string }) {
  const [sales, setSales] = useState<Sales>();
  const [vendors, setVendors] = useState<Vendors>();
  const today = new Date().toISOString().slice(0,10);
  return <div className="grid gap-8">
    <section className="grid gap-4" aria-labelledby="sales-tax-summary">
      <h2 id="sales-tax-summary" className="text-lg">Sales tax reconciliation</h2>
      <p className="text-sm text-muted-foreground">Review provider-reported tax against the sales tax liability account. Remittances and manual adjustments can change the ledger total.</p>
      <WorkspaceForm label="Run sales tax report" onSubmit={async data => {
        const query = new URLSearchParams({ from: String(data.get("tax-start")), through: String(data.get("tax-end")) });
        setSales(await load<Sales>("us-tax-report?" + query));
      }}>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field id="tax-start" label="Start date" type="date" initial={today.slice(0,7)+"-01"} />
          <Field id="tax-end" label="End date" type="date" initial={today} />
        </div>
      </WorkspaceForm>
      {sales && <div className="grid gap-3">
        <p className="text-sm">{sales.start} to {sales.end} · Provider tax {money(sales.sourceTax)} · Ledger movement {money(sales.ledgerMovement)}</p>
        <Button className="w-fit min-h-11" variant="outline" onClick={() => exportRows(`sales-tax-${sales.end}.csv`, [
          ["Jurisdiction","Provider reference","Invoice reference","Date","Taxable USD cents","Tax USD cents"],
          ...sales.rows.map(row => [spreadsheetText(row.jurisdiction),spreadsheetText(row.source_reference),spreadsheetText(row.reference),row.book_date,row.taxable_cents,row.amount_cents]),
        ])}>Export sales tax CSV</Button>
        <Table><TableHeader><TableRow><TableHead>Jurisdiction</TableHead><TableHead>Invoice</TableHead><TableHead className="text-right">Tax</TableHead></TableRow></TableHeader>
          <TableBody>{sales.rows.map(row => <TableRow key={row.source_reference}><TableCell>{row.jurisdiction}</TableCell><TableCell>{row.reference}</TableCell><TableCell className="text-right tabular-nums">{money(row.amount_cents)}</TableCell></TableRow>)}</TableBody>
        </Table>
        {!sales.rows.length && <p className="text-sm text-muted-foreground">No source tax entries for these dates.</p>}
      </div>}
    </section>
    <section className="grid gap-4 border-t pt-5" aria-labelledby="vendor-payments">
      <h2 id="vendor-payments" className="text-lg">Contractor payments</h2>
      <p className="text-sm text-muted-foreground">Export flagged vendor payments by payment method for the accountant to review.</p>
      <WorkspaceForm variant="outline" label="Run contractor payment report" onSubmit={async data => {
        setVendors(await load<Vendors>("us-vendor-report?year=" + encodeURIComponent(String(data.get("year")))));
      }}>
        <Field id="year" label="Calendar year" initial={today.slice(0,4)} />
      </WorkspaceForm>
      {vendors && <div className="grid gap-3">
        <Button className="w-fit min-h-11" variant="outline" onClick={() => exportRows(`vendor-payments-${vendors.year}.csv`, [
          ["Vendor","Payment method","Payments","Paid USD cents"],
          ...vendors.rows.map(row => [spreadsheetText(row.counterparty),row.payment_method,String(row.payments),row.paid_cents]),
        ])}>Export contractor payment CSV</Button>
        <Table><TableHeader><TableRow><TableHead>Vendor</TableHead><TableHead>Method</TableHead><TableHead className="text-right">Paid</TableHead></TableRow></TableHeader>
          <TableBody>{vendors.rows.map(row => <TableRow key={row.counterparty + ":" + row.payment_method}>
            <TableCell>{row.counterparty}</TableCell><TableCell>{row.payment_method}</TableCell><TableCell className="text-right tabular-nums">{money(row.paid_cents)}</TableCell>
          </TableRow>)}</TableBody>
        </Table>
        {!vendors.rows.length && <p className="text-sm text-muted-foreground">No flagged payments in {vendors.year}.</p>}
      </div>}
    </section>
  </div>;
}
