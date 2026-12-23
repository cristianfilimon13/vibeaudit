"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { AlertCircle, Bell, Loader2, MailX } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Toggle } from "@/components/redesign";
import type { NotificationPrefs } from "@/lib/notifications/prefs";

const ENDPOINT = "/api/user/notification-prefs";

const VISIBLE_KEYS = [
  "emailOnRunComplete",
  "emailOnRunFailed",
  "emailOnSourceDisconnected",
] as const;

type VisibleKey = (typeof VISIBLE_KEYS)[number];
type VisiblePrefs = Pick<NotificationPrefs, VisibleKey>;

const labels: Record<VisibleKey, { title: string; desc: string }> = {
  emailOnRunComplete: {
    title: "Audit run complete",
    desc: "Email me when an audit run finishes.",
  },
  emailOnRunFailed: {
    title: "Audit run failed",
    desc: "Email me when a worker could not finish.",
  },
  emailOnSourceDisconnected: {
    title: "GitHub source disconnected",
    desc: "Email me when a GitHub App install stops serving a project.",
  },
};

type PrefsState =
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; confirmed: VisiblePrefs };

/** The visible prefs from a response body, or null when the body has another shape. */
function toVisiblePrefs(body: unknown): VisiblePrefs | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const { emailOnRunComplete, emailOnRunFailed, emailOnSourceDisconnected } =
    body as Record<string, unknown>;
  if (
    typeof emailOnRunComplete !== "boolean" ||
    typeof emailOnRunFailed !== "boolean" ||
    typeof emailOnSourceDisconnected !== "boolean"
  ) {
    return null;
  }
  return { emailOnRunComplete, emailOnRunFailed, emailOnSourceDisconnected };
}

/**
 * The prefs the server confirmed. Throws on an HTTP error, a body that is not
 * JSON, and a body without the three booleans: none of them confirms a value.
 */
async function readConfirmedPrefs(res: Response): Promise<VisiblePrefs> {
  if (!res.ok) {
    throw new Error(`Notification preferences request failed (${res.status})`);
  }
  const prefs = toVisiblePrefs(await res.json());
  if (!prefs) throw new Error("Notification preferences response has an unexpected shape");
  return prefs;
}

export function NotificationPrefsCard({
  emailConfigured,
  onOpenEmailSetup,
}: {
  emailConfigured: boolean;
  /** Set only for the super-admin, who can turn email on (Integrations tab). */
  onOpenEmailSetup?: () => void;
}) {
  const [prefs, setPrefs] = useState<PrefsState>({ status: "loading" });
  // The change on its way to the server. The switch shows it until the
  // response is processed; then only the confirmed value counts.
  const [pending, setPending] = useState<{ key: VisibleKey; value: boolean } | null>(
    null
  );
  const [saveFailed, setSaveFailed] = useState(false);
  // Synchronous guard: two clicks in the same tick, before React re-renders
  // the disabled switches, must still send one PATCH.
  const savingRef = useRef(false);

  // The state updates sit in promise callbacks, not after an `await`: the
  // react-hooks lint reads a setState after an `await` as synchronous.
  const loadPrefs = useCallback(
    (cancelled?: () => boolean) =>
      fetch(ENDPOINT)
        .then(readConfirmedPrefs)
        .then(
          (confirmed) => {
            if (!cancelled?.()) setPrefs({ status: "ready", confirmed });
          },
          () => {
            // The failure becomes the visible error state with Retry.
            if (!cancelled?.()) setPrefs({ status: "error" });
          },
        ),
    [],
  );

  useEffect(() => {
    let alive = true;
    void loadPrefs(() => !alive);
    return () => {
      alive = false;
    };
  }, [loadPrefs]);

  function retryLoad() {
    setPrefs({ status: "loading" });
    void loadPrefs();
  }

  async function updatePref(key: VisibleKey) {
    if (savingRef.current || prefs.status !== "ready") return;
    savingRef.current = true;
    // The next value always starts from the confirmed one, never from a
    // change the server did not accept.
    const value = !prefs.confirmed[key];
    setPending({ key, value });
    setSaveFailed(false);
    try {
      const res = await fetch(ENDPOINT, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ [key]: value }),
      });
      const confirmed = await readConfirmedPrefs(res);
      setPrefs({ status: "ready", confirmed });
      toast.success("Notification settings saved");
    } catch {
      // The failure becomes the visible save error; the switch falls back
      // to the confirmed value when `pending` clears below.
      setSaveFailed(true);
    } finally {
      savingRef.current = false;
      setPending(null);
    }
  }

  return (
    <Card id="notifications">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Bell className="h-5 w-5" />
          Notifications
        </CardTitle>
        <CardDescription>
          Choose which audit run emails should reach your inbox.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {!emailConfigured && (
          <div className="flex items-start gap-2 rounded-[8px] border border-dashed p-3 text-xs text-muted-foreground">
            <MailX className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            {/* Only the super-admin can turn email on (the setup card in
                Integrations), so they get the way there; everyone else gets
                who to ask. */}
            <div className="flex flex-col items-start gap-1">
              <span>Email is off on this instance. Your choices still save.</span>
              {onOpenEmailSetup ? (
                <Button
                  type="button"
                  variant="link"
                  size="xs"
                  className="h-auto p-0 text-xs"
                  onClick={onOpenEmailSetup}
                >
                  Set up email in Integrations
                </Button>
              ) : (
                <span>Ask the admin of this instance to turn it on.</span>
              )}
            </div>
          </div>
        )}
        {prefs.status === "loading" ? (
          <div className="flex items-center text-sm text-muted-foreground">
            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            Loading…
          </div>
        ) : prefs.status === "error" ? (
          <div className="flex flex-col items-start gap-3 rounded-md border border-severity-high/30 bg-severity-high/10 p-3 text-sm">
            <div className="flex items-center gap-2 text-severity-high">
              <AlertCircle className="h-4 w-4" />
              Couldn&apos;t load notification preferences.
            </div>
            <Button variant="outline" size="sm" onClick={retryLoad}>
              Retry
            </Button>
          </div>
        ) : (
          <>
            {saveFailed && (
              <div
                role="alert"
                className="flex items-center gap-2 rounded-md border border-severity-high/30 bg-severity-high/10 p-3 text-sm text-severity-high"
              >
                <AlertCircle className="h-4 w-4 shrink-0" />
                Couldn&apos;t save this change. The previous value is back.
              </div>
            )}
            {VISIBLE_KEYS.map((key) => (
              <div
                key={key}
                className="flex items-center justify-between gap-4 rounded-[8px] border p-3"
              >
                <div>
                  <div className="text-sm font-medium">{labels[key].title}</div>
                  <div className="text-xs text-muted-foreground">{labels[key].desc}</div>
                </div>
                <div className="flex items-center gap-2">
                  {pending?.key === key && (
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" />
                  )}
                  <Toggle
                    checked={
                      pending?.key === key ? pending.value : prefs.confirmed[key]
                    }
                    onChange={() => updatePref(key)}
                    disabled={pending !== null}
                    aria-label={labels[key].title}
                  />
                </div>
              </div>
            ))}
          </>
        )}
      </CardContent>
    </Card>
  );
}
