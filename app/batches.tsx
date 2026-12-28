"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { Line } from "@/server/ledger";
import { departmentLabel, type Department } from "./departments";
import { Field, WorkspaceForm } from "./forms";
import { RejectDraft } from "./reject-draft";

type Load = <T>(action: string, input?: Record<string, unknown>) => Promise<T>;
type Journal = { id: string; memo: string; book_date: string; lines: (Line & { name: string })[] };
export type Batch = {
  id: string; source: string; created_by: string; posted_at: string | null; rejected_at: string | null;
  journals: number; first_date: string; last_date: string;
};

export function BatchImport({ load, refresh }: { load: Load; refresh: () => Promise<void> }) {
  const [id, setId] = useState("");
  return <WorkspaceForm label="Create batch" onSuccess="Batch saved for independent review." onSubmit={async data => {
    const file = data.get("journal-file");
    if (!(file instanceof File) || file.size < 1 || file.size > 240000) throw new Error("Choose a CSV file up to 240 KB.");
    const batchId = id || crypto.randomUUID();
    setId(batchId);
    await load("batch-import", { id: batchId, source: data.get("source"), csv: await file.text() });
    setId("");
    await refresh();
  }}>
    <Field id="source" label="Source name" hint="Use a stable name for each payroll, expense or accounting export." />
    <div className="grid gap-2">
      <Label htmlFor="journal-file">Journal CSV</Label>
      <Input id="journal-file" name="journal-file" type="file" accept=".csv,text/csv" required className="min-h-11" aria-describedby="batch-format" />
      <div id="batch-format" className="grid gap-2 text-sm text-muted-foreground">
        <p>Use the columns reference, date, memo, account and amount in that order. An optional department column can follow amount.</p>
        <p>Rows with the same reference form one journal. Give them the same date (YYYY-MM-DD) and memo. Use positive amounts for debits and negative amounts for credits. The amounts for each reference must add up to zero.</p>
        <p>The fictional example uses account codes 5000 and 1000. For your own imports, use existing account codes from your workspace.</p>
      </div>
      <Button asChild variant="outline" className="w-fit min-h-11">
        <a href="/journal-batch-example.csv" download>Download example CSV</a>
      </Button>
    </div>
  </WorkspaceForm>;
}

export function BatchDetail({ batch, departments, canReview, load, money, refresh }: {
  batch: Batch; departments: Department[]; canReview: boolean; load: Load; money: (value: string) => string; refresh: () => Promise<void>;
}) {
  const [data, setData] = useState<Journal[]>();
  const [error, setError] = useState("");
  const [page, setPage] = useState(0);
  useEffect(() => {
    load<Journal[]>("batch-detail?id=" + encodeURIComponent(batch.id)).then(setData, reason => setError(reason.message));
  }, [batch.id, load]);
  const start = page * 20;
  return <div className="grid gap-4">
    {batch.rejected_at && <p role="status" className="text-sm">Batch rejected.</p>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {!data && !error && <p role="status">Loading batch journals…</p>}
    {data && <ol className="grid divide-y">
      {data.slice(start,start+20).map(journal => <li key={journal.id} className="grid gap-2 py-3">
        <p className="font-medium">{journal.memo} · {journal.book_date}</p>
        <ul className="grid gap-1">{journal.lines.map((line,index) => <li key={index} className="flex justify-between gap-3 text-sm">
          <span className="wrap-anywhere">
            {line.account} · {line.name}
            <span className="block text-muted-foreground">Department: {departmentLabel(line.department, departments)}</span>
          </span>
          <span className="tabular-nums">{money(line.cents)}</span>
        </li>)}</ul>
      </li>)}
    </ol>}
    {data && data.length > 20 && <div className="flex items-center gap-3">
      <Button variant="outline" className="min-h-11" onClick={() => setPage(page-1)} disabled={page === 0}>Previous</Button>
      <span className="text-sm">Page {page+1}</span>
      <Button variant="outline" className="min-h-11" onClick={() => setPage(page+1)} disabled={start+20 >= data.length}>Next</Button>
    </div>}
    {data && canReview && !batch.posted_at && !batch.rejected_at && <div className="grid justify-items-start gap-3">
      <WorkspaceForm label="Post batch" onSuccess="Batch posted." onSubmit={async () => {
        await load("batch-post", { id: batch.id });
        await refresh();
      }} />
      <RejectDraft kind="batch" name={batch.source} onReject={async () => {
        await load("batch-reject", { id: batch.id });
        await refresh();
      }} />
    </div>}
  </div>;
}
