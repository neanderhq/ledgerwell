"use client";

import { useState } from "react";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Field, WorkspaceForm } from "./forms";

export type Department = { code: string; name: string };

export function departmentLabel(code: string | null, departments: Department[]) {
  if (code === null) return "Unassigned";
  const department = departments.find(item => item.code === code);
  return department ? `${department.name} (${code})` : code;
}

export function DepartmentField({ id, departments, required = false, initial, emptyLabel = "No department selected" }: {
  id: string; departments: Department[]; required?: boolean; initial?: string; emptyLabel?: string;
}) {
  return <div className="grid gap-2">
    <Label htmlFor={id}>Department</Label>
    <Select name={id} required={required} defaultValue={initial ?? (required ? undefined : "all")}>
      <SelectTrigger id={id} className="min-h-11 w-full"><SelectValue placeholder="Choose department" /></SelectTrigger>
      <SelectContent>
        {!required && <SelectItem value="all">{emptyLabel}</SelectItem>}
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
