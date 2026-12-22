"use client";

import { useState } from "react";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { StoreLocation } from "@/server/ledger";
import { Field, WorkspaceForm } from "./forms";

export function StoreLocationField({ locations, allLabel }: { locations: StoreLocation[]; allLabel: string }) {
  return <div className="grid min-w-0 gap-2">
    <Label htmlFor="location">Store location</Label>
    <Select name="location" defaultValue="all">
      <SelectTrigger id="location" className="min-h-11 w-full"><SelectValue /></SelectTrigger>
      <SelectContent>
        <SelectItem value="all">{allLabel}</SelectItem>
        {locations.map(location => <SelectItem key={location.id} value={location.id}>{location.name}</SelectItem>)}
      </SelectContent>
    </Select>
  </div>;
}

export function AddStoreLocation({ create }: { create: (data: { name: FormDataEntryValue | null }) => Promise<void> }) {
  const [version, setVersion] = useState(0);
  return <WorkspaceForm key={version} label="Create store location" onSubmit={async data => {
    await create({ name: data.get("name") });
    setVersion(value => value + 1);
  }}>
    {version > 0 && <p role="status" className="text-sm">Store location created.</p>}
    <Field id="name" label="Store location name" />
  </WorkspaceForm>;
}
