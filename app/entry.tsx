"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { BookOpen } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Field, WorkspaceForm } from "./forms";

type Mode = "password" | "link" | "setup";

export function Entry({ load, onSignedIn }: {
  load: <T>(action: string, data?: Record<string, unknown>) => Promise<T>;
  onSignedIn: () => Promise<void>;
}) {
  const [mode, setMode] = useState<Mode>("password");
  const [link, setLink] = useState<{ code: string; setup: boolean }>();
  const heading = useRef<HTMLHeadingElement>(null);
  const setupButton = useRef<HTMLButtonElement>(null);
  const focusAfterRetry = useRef(false);
  const moveFocus = useRef(false);
  const [setupStatus, setSetupStatus] = useState<"checking" | "retrying" | "required" | "initialized" | "unavailable">("checking");
  const checkSetup = useCallback(async () => {
    try {
      const { setupRequired } = await load<{ setupRequired: boolean }>("setup-status");
      setSetupStatus(setupRequired ? "required" : "initialized");
    } catch {
      focusAfterRetry.current = false;
      setSetupStatus("unavailable");
    }
  }, [load]);
  useEffect(() => {
    const timer = window.setTimeout(() => { void checkSetup(); }, 0);
    return () => window.clearTimeout(timer);
  }, [checkSetup]);
  useEffect(() => {
    if (!focusAfterRetry.current || (setupStatus !== "required" && setupStatus !== "initialized")) return;
    focusAfterRetry.current = false;
    (setupButton.current ?? heading.current)?.focus();
  }, [setupStatus]);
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
  const password = !link && mode === "password";
  const action = link ? (setup ? "setup" : "redeem-sign-in-link")
    : password ? "sign-in" : setup ? "send-setup-link" : "send-sign-in-link";
  const title = setup ? "Set up your workspace" : "Sign in";
  const label = link ? (setup ? "Create workspace" : "Sign in")
    : password ? "Sign in" : "Send sign-in link";
  const description = link ? "Enter the email address where you received the link."
    : setup ? "Use the email address you published with in Neander."
      : password ? "Access your accounting workspace." : "Sign in with a link sent to your email.";

  useEffect(() => {
    if (moveFocus.current) {
      moveFocus.current = false;
      heading.current?.focus();
    }
  }, [action]);

  return <main className="grid min-h-svh place-items-center bg-muted/40 p-4 sm:p-8">
    <section className="w-full max-w-md rounded-xl border bg-card p-6 shadow-sm sm:p-9">
      <div className="mb-6 flex items-center gap-2 text-sm font-semibold"><BookOpen size={18} aria-hidden /> Ledgerwell</div>
      <h1 ref={heading} tabIndex={-1} className="mb-2 text-3xl">{title}</h1>
      <p className="mb-7 text-sm text-muted-foreground">{description}</p>
      <WorkspaceForm key={action} label={label}
        onSuccess={!link && !password ? "If this address has access, check your email for a sign-in link." : undefined}
        onSubmit={async data => {
          const input = Object.fromEntries(data);
          await load(action, { ...input, ...(link && { code: link.code }) });
          if (password || link) await onSignedIn();
        }}>
        {link?.setup && <Field id="name" label="Workspace name" autoComplete="organization" />}
        <Field id="email" label="Email" type="email" autoComplete="username" />
        {password && <Field id="password" label="Password" type="password" autoComplete="current-password" />}
      </WorkspaceForm>
      <div className="mt-4 flex flex-wrap gap-2">
        {(link || mode !== "password") && <Button className="min-h-11" variant="outline"
          onClick={() => switchMode("password")}>Back to sign in</Button>}
        {!link && mode === "password" && <Button className="min-h-11" variant="outline"
          onClick={() => switchMode("link")}>Use an email link</Button>}
        {!link && setupStatus === "required" && mode !== "setup" && <Button ref={setupButton} className="min-h-11" variant="outline"
          onClick={() => switchMode("setup")}>Set up workspace</Button>}
      </div>
      {!link && (setupStatus === "unavailable" || setupStatus === "retrying") && <div className="mt-4">
        <p role="status" className="mb-2 text-sm text-muted-foreground">
          {setupStatus === "retrying" ? "Checking workspace setup…" : "Workspace setup status is temporarily unavailable."}
        </p>
        <Button className="min-h-11" variant="outline" aria-disabled={setupStatus === "retrying"} onClick={() => {
          if (setupStatus === "retrying") return;
          focusAfterRetry.current = true;
          setSetupStatus("retrying");
          void checkSetup();
        }}>Retry setup status</Button>
      </div>}
    </section>
  </main>;
}
