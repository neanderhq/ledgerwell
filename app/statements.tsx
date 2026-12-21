"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { spreadsheetText } from "./forms";
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { DepartmentField, type Department } from "./departments";
import { Field, WorkspaceForm } from "./forms";
import type { StoreLocation } from "@/server/ledger";
import { StoreLocationField } from "./store-locations";

type Row = { code: string; name: string; kind: string; cents: string };
type Report = { profitLoss: Row[]; balanceSheet: Row[] | null; department: string | null; location?: StoreLocation; start: string; end: string; netIncome: string; totalAssets: string | null; totalLiabilitiesAndEquity: string | null };
type Load = <T>(action: string, input?: Record<string, unknown>) => Promise<T>;

export function Statements({ load, money, departments, selectedDepartment, locations = [] }: { load: Load; money: (cents: string) => string; departments: Department[]; selectedDepartment?: string; locations?: StoreLocation[] }) {
  const [report, setReport] = useState<Report>();
  const departmentName = report?.department ? departments.find(item => item.code === report.department)?.name ?? report.department : null;
  const scope = [departmentName, report?.location?.name].filter(Boolean).join(" · ") || "Company-wide";
  const today = new Date().toISOString().slice(0, 10);
  function exportReport(rows: Row[], title: string) {
    if (!report) return;
    const cells = [
      ["Account", "Name", "Classification", "USD cents", "Scope", "Period start", "Period end"],
      ...rows.map(row => [row.code,spreadsheetText(row.name),row.kind,row.cents,spreadsheetText(scope),title === "balance-sheet" ? "" : report.start,report.end]),
    ];
    const csv = cells.map(values => values.map(value => '"' + value.replaceAll('"','""') + '"').join(",")).join("\r\n");
    const link = document.createElement("a");
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
    link.href = url;
    const dateLabel = title === "balance-sheet" ? report.end : `${report.start}-to-${report.end}`;
    const scopeLabel = [report.department?.toLowerCase(), report.location?.id].filter(Boolean).join("-") || "company";
    link.download = `ledgerwell-${title}-${scopeLabel}-${dateLabel}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  }
  return <div className="grid gap-6">
    <WorkspaceForm label="Run statements" onSubmit={async data => {
      const params = new URLSearchParams({ from: String(data.get("from")), through: String(data.get("through")) });
      const department = selectedDepartment ?? data.get("department");
      if (department && department !== "all") params.set("department",String(department));
      const location = data.get("location");
      if (location && location !== "all") params.set("location",String(location));
      setReport(await load<Report>("financial-statements?" + params));
    }}>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field id="from" label="Period start" type="date" initial={today.slice(0,7) + "-01"} />
        <Field id="through" label="Period end" type="date" initial={today} />
      </div>
      {!selectedDepartment && <DepartmentField id="department" departments={departments} />}
      {locations.length > 0 && <StoreLocationField locations={locations} allLabel="All store locations" />}
    </WorkspaceForm>
    {report && <>
      <StatementTable title="Profit and loss" subtitle={`${scope} · ${report.start} to ${report.end}`} rows={report.profitLoss}
        totals={[["Net income",report.netIncome]]} money={money} onExport={() => exportReport(report.profitLoss,"profit-and-loss")} />
      {report.balanceSheet && <StatementTable title="Balance sheet" subtitle={`As of ${report.end}`} rows={report.balanceSheet}
        totals={[["Total assets",report.totalAssets ?? "0"],["Total liabilities and equity",report.totalLiabilitiesAndEquity ?? "0"]]}
        money={money} onExport={() => { if (report.balanceSheet) exportReport(report.balanceSheet,"balance-sheet"); }} />}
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
