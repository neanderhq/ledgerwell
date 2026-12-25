"use client";

import { useEffect, useRef, useState } from "react";
import { BookOpen } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Field, WorkspaceForm } from "./forms";

type Mode = "link" | "setup";

export function Entry({ ready, load, onSignedIn }: {
  ready: boolean | null;
  load: (action: string, data: Record<string, unknown>) => Promise<unknown>;
  onSignedIn: () => Promise<void>;
}) {
  const [mode, setMode] = useState<Mode>("link");
  const [link, setLink] = useState<{ code: string; setup: boolean }>();
  const heading = useRef<HTMLHeadingElement>(null);
  const moveFocus = useRef(false);
  useEffect(() => {
    const url = new URL(window.location.href);
    const code = url.searchParams.get("oobCode");
    if (!code) return;
    const setup = url.searchParams.get("entry") === "setup"
      || url.searchParams.get("continueUrl") === `${url.origin}/?entry=setup`;
    window.history.replaceState(null, "", url.pathname);
    queueMicrotask(() => {
      moveFocus.current = true;
      setLink({ code, setup });
    });
  }, []);

  function switchMode(next: Mode) {
    moveFocus.current = true;
    setLink(undefined);
    setMode(next);
  }

  const setup = link?.setup ?? mode === "setup";
  const action = link ? (setup ? "setup" : "redeem-sign-in-link")
    : setup ? "send-setup-link" : "send-sign-in-link";
  const title = setup ? "Set up your workspace" : "Sign in";
  const label = link ? (setup ? "Create workspace" : "Sign in")
    : "Send sign-in link";
  const description = link ? "Enter the email address where you received the link."
    : setup ? "Use the email address you published with in Neander."
      : "Sign in with a link sent to your email.";

  useEffect(() => {
    if (moveFocus.current) {
      moveFocus.current = false;
      heading.current?.focus();
    }
  }, [action]);

  return <main className="grid min-h-svh place-items-center bg-muted/40 p-4 sm:p-8">
    <section className="ledger-entry min-w-0 w-full max-w-md rounded-xl border bg-card p-6 shadow-sm sm:p-9">
      <div className="mb-6 flex items-center gap-2 text-sm font-semibold"><span className="grid size-7 place-items-center rounded-full bg-[#1e3a8a] text-white"><BookOpen size={16} aria-hidden /></span> Neander Accounting</div>
      <h1 ref={heading} tabIndex={-1} className="mb-2 text-3xl">{title}</h1>
      <p className="mb-7 text-sm text-muted-foreground">{description}</p>
      <WorkspaceForm key={action} label={label}
        onSuccess={!link ? "If this address has access, check your email for a sign-in link." : undefined}
        onSubmit={async data => {
          const input = Object.fromEntries(data);
          await load(action, { ...input, ...(link && { code: link.code }) });
          if (link) await onSignedIn();
        }}>
        {link?.setup && <Field id="name" label="Workspace name" autoComplete="organization" />}
        <Field id="email" label="Email" type="email" autoComplete="username" />
      </WorkspaceForm>
      <div className="mt-4 grid gap-2 sm:flex sm:flex-wrap">
        {(link || mode === "setup") && <Button className="min-h-11" variant="outline"
          onClick={() => switchMode("link")}>Back to sign in</Button>}
        {!link && ready && mode !== "setup" && <Button className="min-h-11" variant="outline"
          onClick={() => switchMode("setup")}>Set up workspace</Button>}
      </div>
    </section>
  </main>;
}
