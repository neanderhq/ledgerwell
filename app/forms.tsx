"use client";

import { useLayoutEffect, useRef, useState, type FormEvent, type ReactNode, type Ref } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

type Submit = (data: FormData) => Promise<void>;

export function Field({ id, label, type = "text", initial, autoComplete, hint }: {
  id: string; label: string; type?: string; initial?: string; autoComplete?: string; hint?: string;
}) {
  return <div className="grid gap-2">
    <Label htmlFor={id}>{label}</Label>
    <Input className="min-h-11" id={id} name={id} type={type} required defaultValue={initial} autoComplete={autoComplete}
      aria-describedby={hint ? id + "-hint" : undefined} />
    {hint && <p id={id + "-hint"} className="text-sm text-muted-foreground">{hint}</p>}
  </div>;
}

export function WorkspaceForm({ children, label, onSubmit, onSuccess, onSettled, errorAction, onCancel, disabled = false, variant = "default", buttonRef }: {
  children?: ReactNode; label: string; onSubmit: Submit; onSuccess?: string; disabled?: boolean; variant?: "default" | "outline";
  buttonRef?: Ref<HTMLButtonElement>; errorAction?: (error: Error) => ReactNode; onCancel?: () => void; onSettled?: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ text: string; error?: Error }>();
  const settled = useRef(false);
  useLayoutEffect(() => {
    if (busy || disabled || !settled.current) return;
    settled.current = false;
    onSettled?.();
  }, [busy, disabled, onSettled]);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || disabled) return;
    const data = new FormData(event.currentTarget);
    setBusy(true);
    setNotice(undefined);
    try {
      await onSubmit(data);
      if (onSuccess) setNotice({ text: onSuccess });
    } catch (error) {
      const problem = error instanceof Error ? error : new Error("Try again.");
      setNotice({ error: problem, text: problem.message });
    } finally {
      settled.current = true;
      setBusy(false);
    }
  }
  const submitButton = <Button ref={buttonRef} className="w-fit min-h-11" variant={variant} type="submit"
    disabled={busy || disabled}>{busy ? "Working…" : label}</Button>;
  return <form className="grid w-full max-w-2xl gap-5" onSubmit={submit}>
    {children}
    {notice && <p role={notice.error ? "alert" : "status"} className={notice.error ? "text-sm text-destructive" : "text-sm"}>{notice.text}</p>}
    {notice?.error && errorAction?.(notice.error)}
    {onCancel ? <div className="flex flex-wrap gap-2">
      {submitButton}
      <Button type="button" className="w-fit min-h-11" variant="outline" onClick={onCancel} disabled={busy}>Cancel editing</Button>
    </div> : submitButton}
  </form>;
}


export function spreadsheetText(value: string) {
  return /^[\s]*[=+@-]/.test(value) ? "'" + value : value;
}
