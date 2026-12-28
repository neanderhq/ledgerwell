"use client";

import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter,
  AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger,
} from "@/components/ui/alert-dialog";

export function RejectDraft({ kind, name, onReject }: {
  kind: "journal" | "batch"; name: string; onReject: () => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const trigger = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<HTMLButtonElement | null>(null);

  return <AlertDialog open={open} onOpenChange={next => {
    if (pending) return;
    setError("");
    setOpen(next);
  }}>
    <AlertDialogTrigger asChild><Button ref={trigger} variant="outline" className="min-h-11">Reject {kind}</Button></AlertDialogTrigger>
    <AlertDialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto motion-reduce:animate-none"
      onEscapeKeyDown={event => { if (pending) event.preventDefault(); }} onCloseAutoFocus={event => {
      if (returnFocus.current && !trigger.current?.isConnected) {
        event.preventDefault();
        returnFocus.current.focus();
      }
    }}>
      <AlertDialogHeader>
        <AlertDialogTitle>Reject this {kind}?</AlertDialogTitle>
        <AlertDialogDescription className="wrap-anywhere">
          “{name}” will stay in the journal history. {kind === "batch"
            ? "None of its journals can be posted."
            : "It can no longer be posted."}
        </AlertDialogDescription>
      </AlertDialogHeader>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <AlertDialogFooter>
        <AlertDialogCancel disabled={pending} className="min-h-11">Cancel</AlertDialogCancel>
        <Button type="button" variant="destructive" className="min-h-11" disabled={pending} onClick={async () => {
          setPending(true);
          setError("");
          try {
            returnFocus.current = trigger.current?.closest(".at-framework")?.querySelector('button[aria-label="Close record"]') ?? null;
            await onReject();
            setOpen(false);
          } catch (cause) {
            setError(cause instanceof Error ? cause.message : `The ${kind} could not be rejected. Try again.`);
          } finally {
            setPending(false);
          }
        }}>{pending ? "Rejecting…" : "Confirm rejection"}</Button>
      </AlertDialogFooter>
    </AlertDialogContent>
  </AlertDialog>;
}
