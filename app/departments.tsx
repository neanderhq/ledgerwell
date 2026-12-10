"use client";

import { useState } from "react";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Field, WorkspaceForm } from "./forms";

export type Department = { code: string; name: string };
export function DepartmentField({ id, departments }: { id: string; departments: Department[] }) {
  return <div className="grid gap-2">
    <Label htmlFor={id}>Department</Label>
    <Select name={id} defaultValue="all">
      <SelectTrigger id={id} className="min-h-11 w-full"><SelectValue /></SelectTrigger>
      <SelectContent>
        <SelectItem value="all">No department selected</SelectItem>
        {departments.map(d => <SelectItem key={d.code} value={d.code}>{d.name}</SelectItem>)}
      </SelectContent>
    </Select>
  </div>;
}

export function AddDepartment({ create }: { create: (data: Record<string, unknown>) => Promise<void> }) {
  const [version, setVersion] = useState(0);
  return <WorkspaceForm key={version} label="Create department" onSubmit={async data => {
    await create(Object.fromEntries(data));
    setVersion(value => value+1);
  }}>
    {version > 0 && <p role="status" className="text-sm">Department created.</p>}
    <Field id="code" label="Department code" />
    <Field id="name" label="Department name" />
  </WorkspaceForm>;
}
