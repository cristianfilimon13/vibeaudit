"use client";

import { useState, useTransition, type FormEvent, type Ref } from "react";
import { useRouter } from "next/navigation";
import { Loader2, Mail, Send, Trash2, TriangleAlert } from "lucide-react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { EmailSetup } from "@/lib/notifications/email-setup";

interface EmailSetupCardProps {
  setup: EmailSetup;
  /** The settings tabs focus the card when the Notifications note leads here. */
  ref?: Ref<HTMLDivElement>;
}

type Action = "save" | "test" | "remove";

function Warning({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex items-start gap-2 rounded-[8px] border border-severity-medium/30 bg-severity-medium/10 p-3 text-sm">
      <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" />
      <div className="space-y-1">{children}</div>
    </div>
  );
}

// The super-admin turns the instance email on here: the Resend key and the
// sender go to /api/admin/email, the key comes back only masked. After each
// change the page refreshes, so this card and the Notifications note show the
// new state. Shown to the super-admin only (src/app/(dashboard)/settings/page.tsx).
export function EmailSetupCard({ setup, ref }: EmailSetupCardProps) {
  const router = useRouter();
  const [refreshing, startRefresh] = useTransition();
  const [apiKey, setApiKey] = useState("");
  // The example.com default never prefills the field: Resend rejects it.
  const senderFromSetup = setup.senderIsPlaceholder ? "" : setup.sender;
  const [sender, setSender] = useState(senderFromSetup);
  // The refresh after Save or Remove brings the sender email now goes out
  // from (after Remove: the env file's). The field follows it.
  const [setupSender, setSetupSender] = useState(setup.sender);
  if (setupSender !== setup.sender) {
    setSetupSender(setup.sender);
    setSender(senderFromSetup);
  }
  const [pending, setPending] = useState<Action | null>(null);

  const configured = setup.source !== null;
  const hasSavedKey = setup.source === "settings";
  const canRemove = hasSavedKey || setup.savedKeyUnreadable;
  const busy = pending !== null || refreshing;
  const canSave = sender.trim() !== "" && (apiKey.trim() !== "" || hasSavedKey);
  // The test email goes out with the saved setup, not with the fields on
  // screen: while they differ, the test waits for a save.
  const unsaved = apiKey.trim() !== "" || sender.trim() !== senderFromSetup;

  async function call(
    action: Action,
    url: string,
    init: RequestInit,
    fallbackError: string
  ): Promise<Record<string, unknown> | null> {
    setPending(action);
    try {
      const res = await fetch(url, init);
      const data = (await res.json()) as Record<string, unknown>;
      if (!res.ok) {
        toast.error(typeof data.error === "string" ? data.error : fallbackError);
        return null;
      }
      return data;
    } catch {
      toast.error(fallbackError);
      return null;
    } finally {
      setPending(null);
    }
  }

  async function handleSave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = await call(
      "save",
      "/api/admin/email",
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ apiKey: apiKey.trim(), sender: sender.trim() }),
      },
      "Could not save the email settings"
    );
    if (!data) return;
    setApiKey("");
    toast.success(configured ? "Email settings saved" : "Email is on");
    startRefresh(() => router.refresh());
  }

  async function handleTest() {
    const data = await call(
      "test",
      "/api/admin/email/test",
      { method: "POST" },
      "Could not send the test email"
    );
    if (!data) return;
    toast.success(`Test email sent to ${String(data.to)}`);
  }

  async function handleRemove() {
    const data = await call(
      "remove",
      "/api/admin/email",
      { method: "DELETE" },
      "Could not remove the saved key"
    );
    if (!data) return;
    toast.success("Saved key removed");
    startRefresh(() => router.refresh());
  }

  return (
    <Card
      ref={ref}
      id="email-setup"
      tabIndex={-1}
      aria-labelledby="email-setup-title"
      className="outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
    >
      <CardHeader>
        <div className="flex items-center justify-between gap-3">
          <div>
            <CardTitle id="email-setup-title" className="flex items-center gap-2">
              <Mail className="h-5 w-5" />
              Email
            </CardTitle>
            <CardDescription>
              Sends the audit run emails, the source-disconnect email and the
              auto-start failure email through Resend.
            </CardDescription>
          </div>
          <Badge variant={configured ? "default" : "outline"}>{configured ? "On" : "Off"}</Badge>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {configured && setup.maskedKey ? (
          <div className="space-y-1 text-sm">
            <div className="text-muted-foreground">API key</div>
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] border bg-muted/30 p-3">
              <span className="font-mono text-sm">{setup.maskedKey}</span>
              <span className="text-xs text-muted-foreground">
                {hasSavedKey ? "Saved here" : "From the env file"}
              </span>
            </div>
            {hasSavedKey && setup.envKeySet && (
              <p className="text-xs text-muted-foreground">
                The env file also sets RESEND_API_KEY. The key saved here wins.
              </p>
            )}
            {setup.source === "env" && (
              <p className="text-xs text-muted-foreground">
                A key you save here replaces the one in the env file.
              </p>
            )}
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            No Resend API key is set, so no email goes out.
          </p>
        )}

        {setup.savedKeyUnreadable && (
          <Warning>
            <p>
              The saved key cannot be read: AUTH_SECRET changed after it was saved. Paste the key
              again, or remove it.
            </p>
            {setup.envKeySet && <p>Until then, email uses the key in the env file.</p>}
          </Warning>
        )}
        {configured && setup.senderIsPlaceholder && (
          <Warning>
            <p>
              The sender is on example.com. Resend cannot verify that domain, so it rejects every send.
            </p>
          </Warning>
        )}

        <form onSubmit={handleSave} className="space-y-3">
          <div className="space-y-2">
            <Label htmlFor="email-resend-key">Resend API key</Label>
            <Input
              id="email-resend-key"
              type="password"
              autoComplete="off"
              value={apiKey}
              // Locked while a request or its refresh runs: the save clears
              // the key and the refresh resets the sender, so a later edit
              // would be lost without ever being sent.
              disabled={busy}
              placeholder={hasSavedKey ? "Leave empty to keep the saved key" : "re_..."}
              onChange={(event) => setApiKey(event.target.value)}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="email-sender">Sender</Label>
            <Input
              id="email-sender"
              autoComplete="off"
              value={sender}
              disabled={busy}
              placeholder="VibeAudit <audits@mail.your-domain.com>"
              onChange={(event) => setSender(event.target.value)}
            />
            <p className="text-xs text-muted-foreground">
              An address on a domain you verified in Resend.
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" disabled={busy || !canSave}>
              {pending === "save" && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              {configured ? "Save" : "Turn email on"}
            </Button>
            {configured && (
              <Button
                type="button"
                variant="outline"
                onClick={handleTest}
                disabled={busy || unsaved}
              >
                {pending === "test" ? (
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                ) : (
                  <Send className="mr-2 h-4 w-4" />
                )}
                Send test email
              </Button>
            )}
            {canRemove && (
              <Button type="button" variant="outline" onClick={handleRemove} disabled={busy}>
                {pending === "remove" ? (
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                ) : (
                  <Trash2 className="mr-2 h-4 w-4" />
                )}
                Remove saved key
              </Button>
            )}
          </div>
          {configured && unsaved && (
            <p className="text-xs text-muted-foreground">
              Save changes before sending a test email.
            </p>
          )}
        </form>

        <p className="text-xs text-muted-foreground">
          You can also set <code className="font-mono">RESEND_API_KEY</code> and{" "}
          <code className="font-mono">EMAIL_FROM</code> in the env file, then restart the web app
          and the worker.
        </p>
      </CardContent>
    </Card>
  );
}
