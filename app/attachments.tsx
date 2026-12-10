"use client";

import { useCallback, useEffect, useState } from "react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { WorkspaceForm } from "./forms";

type Load = <T>(action: string, input?: Record<string, unknown>) => Promise<T>;
type Attachment = { id: string; name: string; size: number };

export function Attachments({ journal, allowUpload, load }: { journal: string; allowUpload: boolean; load: Load }) {
  const [id, setId] = useState("");
  const [files, setFiles] = useState<Attachment[]>();
  const [error, setError] = useState("");
  const query = "attachments?journal=" + encodeURIComponent(journal);
  const read = useCallback(async () => setFiles(await load<Attachment[]>(query)), [load,query]);
  useEffect(() => { Promise.resolve().then(read).catch(reason => setError(reason.message)); }, [read]);
  return <div className="grid gap-3">
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {!files && !error && <p className="text-sm" role="status">Loading attachments…</p>}
    {files?.length === 0 && <p className="text-sm text-muted-foreground">No supporting files.</p>}
    {files && files.length > 0 && <ul>{files.map(file => <li key={file.id}>
      <a className="inline-flex min-h-11 items-center underline underline-offset-2" href={`/api/evidence/${journal}/${file.id}`}>
        {file.name}
      </a>
    </li>)}</ul>}
    {allowUpload && <WorkspaceForm label="Attach file" onSuccess="File attached." onSubmit={async data => {
      const file = data.get("journal-evidence");
      if (!(file instanceof File) || file.size < 1 || file.size > 5 * 1024 * 1024) throw new Error("Choose a file up to 5 MB.");
      const attachment = id || crypto.randomUUID();
      setId(attachment);
      const response = await fetch(`/api/evidence/${journal}/${attachment}`, { method: "POST",
        headers: { "content-type": "application/octet-stream", "x-filename": encodeURIComponent(file.name) }, body: file });
      if (!response.ok) throw new Error((await response.json()).message);
      setId("");
      await read();
    }}>
      <div className="grid gap-2">
        <Label htmlFor="journal-evidence">Supporting file</Label>
        <Input id="journal-evidence" name="journal-evidence" required type="file" accept=".pdf,.csv,.txt,.png,.jpg,.jpeg" className="min-h-11" />
      </div>
    </WorkspaceForm>}
  </div>;
}
