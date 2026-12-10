"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { spreadsheetText } from "./forms";
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Field, WorkspaceForm } from "./forms";

type Row = { code: string; name: string; kind: string; cents: string };
type Report = { profitLoss: Row[]; balanceSheet: Row[]; start: string; end: string; netIncome: string; totalAssets: string; totalLiabilitiesAndEquity: string };
type Load = <T>(action: string, input?: Record<string, unknown>) => Promise<T>;

export function Statements({ load, money }: { load: Load; money: (cents: string) => string }) {
  const [report, setReport] = useState<Report>();
  const today = new Date().toISOString().slice(0, 10);
  function exportReport(rows: Row[], title: string) {
    if (!report) return;
    const cells = [["Account", "Name", "Classification", "USD cents"], ...rows.map(row => [row.code,spreadsheetText(row.name),row.kind,row.cents])];
    const csv = cells.map(values => values.map(value => '"' + value.replaceAll('"','""') + '"').join(",")).join("\r\n");
    const link = document.createElement("a");
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
    link.href = url;
    link.download = `ledgerwell-${title}-${report.end}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  }
  return <div className="grid gap-6">
    <WorkspaceForm label="Run statements" onSubmit={async data => {
      const params = new URLSearchParams({ from: String(data.get("from")), through: String(data.get("through")) });
      setReport(await load<Report>("financial-statements?" + params));
    }}>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field id="from" label="Period start" type="date" initial={today.slice(0,7) + "-01"} />
        <Field id="through" label="Period end" type="date" initial={today} />
      </div>
    </WorkspaceForm>
    {report && <>
      <StatementTable title="Profit and loss" subtitle={`${report.start} to ${report.end}`} rows={report.profitLoss}
        totals={[["Net income",report.netIncome]]} money={money} onExport={() => exportReport(report.profitLoss,"profit-and-loss")} />
      <StatementTable title="Balance sheet" subtitle={`As of ${report.end}`} rows={report.balanceSheet}
        totals={[["Total assets",report.totalAssets],["Total liabilities and equity",report.totalLiabilitiesAndEquity]]}
        money={money} onExport={() => exportReport(report.balanceSheet,"balance-sheet")} />
    </>}
  </div>;
}

function StatementTable({ title, subtitle, rows, totals, money, onExport }: {
  title: string; subtitle: string; rows: Row[]; totals: string[][]; money: (value: string) => string; onExport: () => void;
}) {
  return <section className="grid gap-3" aria-label={title}>
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div><h2 className="text-lg">{title}</h2><p className="text-sm text-muted-foreground">{subtitle}</p></div>
      <Button variant="outline" onClick={onExport} className="min-h-11">Export CSV</Button>
    </div>
    <Table>
      <TableHeader><TableRow><TableHead>Account</TableHead><TableHead className="text-right">USD</TableHead></TableRow></TableHeader>
      <TableBody>{rows.map(row => <TableRow key={row.code}>
        <TableCell>{row.code ? `${row.code} · ${row.name}` : row.name}</TableCell>
        <TableCell className="text-right tabular-nums">{money(row.cents)}</TableCell>
      </TableRow>)}</TableBody>
      <TableFooter>{totals.map(([label, cents]) => <TableRow key={label}>
        <TableCell>{label}</TableCell><TableCell className="text-right tabular-nums">{money(cents)}</TableCell>
      </TableRow>)}</TableFooter>
    </Table>
  </section>;
}
