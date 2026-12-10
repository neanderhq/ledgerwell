"use client";

import { useState } from "react";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Field, WorkspaceForm } from "./forms";

export function AccountForm({ create }: { create: (data: Record<string, unknown>) => Promise<void> }) {
  const [version, setVersion] = useState(0);
  return <WorkspaceForm key={version} label="Create account" onSubmit={async data => {
    const values = Object.fromEntries(data);
    await create({ ...values, bankAccount: values["bank-account"] === "on" });
    setVersion(value => value + 1);
  }}>
    {version > 0 && <p role="status" className="text-sm">Account created.</p>}
    <Field id="code" label="Account code" />
    <Field id="name" label="Account name" />
    <div className="grid gap-2">
      <Label htmlFor="kind">Classification</Label>
      <Select name="kind" required>
        <SelectTrigger id="kind" className="min-h-11 w-full"><SelectValue placeholder="Choose classification" /></SelectTrigger>
        <SelectContent>{["asset","liability","equity","income","expense"].map(kind =>
          <SelectItem key={kind} value={kind} className="capitalize">{kind}</SelectItem>)}</SelectContent>
      </Select>
    </div>
    <Label htmlFor="bank-account" className="min-h-11 w-fit">
      <Checkbox id="bank-account" name="bank-account" /> Bank or card account
    </Label>
  </WorkspaceForm>;
}
