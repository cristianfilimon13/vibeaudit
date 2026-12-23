"use client";

import { useCallback, useEffect, useId, useState } from "react";
import { signIn, signOut } from "next-auth/react";
import { AlertCircle, GitBranch, KeyRound, Loader2 } from "lucide-react";
import { toast } from "sonner";

import { SIGN_OUT_REDIRECT_TO } from "@/components/auth/sign-out-button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Section } from "@/components/redesign";
import { cn } from "@/lib/utils";

type Provider = "credentials" | "github";

interface ConnectedAccount {
  provider: Provider;
  connected: boolean;
  canDisconnect: boolean;
}

const PROVIDER_META: Record<
  Provider,
  {
    label: string;
    description: string;
    icon: React.ComponentType<{ className?: string }>;
  }
> = {
  credentials: {
    label: "Credentials",
    description: "Email and password sign-in.",
    icon: KeyRound,
  },
  github: {
    label: "GitHub",
    description: "GitHub OAuth sign-in.",
    icon: GitBranch,
  },
};

const GITHUB_OFF_NOTE = "GitHub sign-in is off on this instance.";

// How the user signs in once a method is disconnected: with the other one.
// The server refuses a disconnect that leaves no usable method.
const SIGN_IN_AGAIN_WITH: Record<Provider, string> = {
  credentials: "your email and password",
  github: "GitHub",
};

function remainingProvider(disconnected: Provider): Provider {
  return disconnected === "github" ? "credentials" : "github";
}

// The server says a row cannot go when no other usable method stays. The
// other row can still read CONNECTED, so the reason names why it does not
// count: GitHub sign-in is off, or the password has no verified email.
function disconnectBlockedReason(
  account: ConnectedAccount,
  accounts: ConnectedAccount[],
  githubEnabled: boolean
): string {
  const other = accounts.find((item) => item.provider !== account.provider);
  if (other?.connected && other.provider === "github" && !githubEnabled) {
    return `${GITHUB_OFF_NOTE} Keep this method connected.`;
  }
  if (other?.connected && other.provider === "credentials") {
    return "Password sign-in needs a verified email. Keep this method connected. To verify the email, run npm run user:set-password -- --email <your email>. It sets a new password and marks the email verified.";
  }
  return "Keep at least one sign-in method connected.";
}

export function ConnectedAccountsCard({
  githubEnabled,
}: {
  githubEnabled: boolean;
}) {
  const [accounts, setAccounts] = useState<ConnectedAccount[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [pendingDisconnect, setPendingDisconnect] =
    useState<ConnectedAccount | null>(null);
  const [busyProvider, setBusyProvider] = useState<Provider | null>(null);

  // The state updates sit in promise callbacks, not after an `await`: the
  // effect calls this, and the react-hooks lint counts a setState after an
  // `await` as synchronous.
  const showAccounts = useCallback(
    (cancelled?: () => boolean) =>
      fetch("/api/auth/connected-accounts")
        .then(async (res) => {
          if (!res.ok) throw new Error("Failed to load connected accounts");
          return (await res.json()) as { accounts?: ConnectedAccount[] };
        })
        .then(
          (data) => {
            if (cancelled?.()) return;
            setAccounts(data.accounts ?? []);
            setLoading(false);
          },
          (loadError: unknown) => {
            if (cancelled?.()) return;
            setError(
              loadError instanceof Error
                ? loadError.message
                : "Failed to load connected accounts"
            );
            setLoading(false);
          }
        ),
    []
  );

  // A reload after a change or a Retry. The first load needs no reset:
  // `loading` starts true and `error` starts empty.
  const loadAccounts = useCallback(() => {
    setLoading(true);
    setError(null);
    return showAccounts();
  }, [showAccounts]);

  useEffect(() => {
    let alive = true;
    void showAccounts(() => !alive);
    return () => {
      alive = false;
    };
  }, [showAccounts]);

  // Without the GitHub App the instance cannot sign in with GitHub, so an
  // unlinked GitHub row would offer a Connect that cannot work. A linked row
  // stays: the user may still disconnect it.
  const visibleAccounts = accounts.filter(
    (account) =>
      account.provider !== "github" || account.connected || githubEnabled
  );

  function connect(provider: Provider) {
    signIn(provider, {
      callbackUrl:
        typeof window === "undefined" ? "/settings" : window.location.href,
    });
  }

  async function disconnect() {
    if (!pendingDisconnect) return;
    setBusyProvider(pendingDisconnect.provider);
    try {
      const res = await fetch(
        `/api/auth/connected-accounts/${pendingDisconnect.provider}`,
        { method: "DELETE" }
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(
          data.error === "last_provider"
            ? "Keep at least one working sign-in method connected."
            : "Could not disconnect account."
        );
        return;
      }
      const label = PROVIDER_META[pendingDisconnect.provider].label;
      toast.success(`${label} disconnected`);
      setPendingDisconnect(null);
      // The disconnect closed every session of the user, this one included.
      // Sign out now, rather than leave a session that closes at its next check.
      try {
        await signOut({ redirectTo: SIGN_OUT_REDIRECT_TO });
      } catch {
        // The disconnect is done, so the list shows it. The cookie stays in
        // this browser until its next check: say so, and point at Sign out.
        toast.error(
          `${label} is disconnected, but this browser could not sign out. Use Sign out to end the session.`
        );
        await loadAccounts();
      }
    } finally {
      setBusyProvider(null);
    }
  }

  return (
    <>
      <Section title="Connected accounts" hint="sign-in methods">
        {/* Stays mounted: a region that mounts with its text is not announced. */}
        <div role="status">
          {loading && (
            <p className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              Loading connected accounts...
            </p>
          )}
        </div>
        {loading ? null : error ? (
          <div className="flex flex-col gap-3 rounded-md border border-severity-high/30 bg-severity-high/10 p-3 text-sm">
            <div className="flex items-center gap-2 text-severity-high">
              <AlertCircle className="h-4 w-4" />
              {error}
            </div>
            <Button variant="outline" size="sm" onClick={() => loadAccounts()}>
              Retry
            </Button>
          </div>
        ) : (
          <div className="divide-y divide-border/60">
            {visibleAccounts.map((account) => (
              <AccountRow
                key={account.provider}
                account={account}
                note={
                  account.provider === "github" && !githubEnabled
                    ? GITHUB_OFF_NOTE
                    : undefined
                }
                disabledReason={disconnectBlockedReason(
                  account,
                  accounts,
                  githubEnabled
                )}
                busy={busyProvider === account.provider}
                onConnect={() => connect(account.provider)}
                onDisconnect={() => setPendingDisconnect(account)}
              />
            ))}
          </div>
        )}
      </Section>

      <AlertDialog
        open={pendingDisconnect !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDisconnect(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Disconnect{" "}
              {pendingDisconnect
                ? PROVIDER_META[pendingDisconnect.provider].label
                : "account"}
              ?
            </AlertDialogTitle>
            <AlertDialogDescription>
              {/* A disconnect closes every session of the user, this one
                  included: say so before it happens, and name the method
                  that still signs in. */}
              {pendingDisconnect
                ? `Disconnecting signs you out on all your devices, this one included. Sign in again with ${SIGN_IN_AGAIN_WITH[remainingProvider(pendingDisconnect.provider)]}.`
                : null}{" "}
              {/* Without the App the unlinked GitHub row is hidden, so there
                  is no Connect to come back to. */}
              {pendingDisconnect?.provider === "github" && !githubEnabled
                ? "GitHub sign-in is off on this instance, so you can't reconnect GitHub after this."
                : "You can reconnect this sign-in method later."}{" "}
              {/* Every audit of a GitHub App project checks the owner's GitHub
                  access first, so it cannot start without a linked account.
                  With sign-in off there is no "connect again": the dialog
                  names the way that works, a token. */}
              {pendingDisconnect?.provider !== "github"
                ? "Active GitHub App installations stay connected."
                : githubEnabled
                  ? "Your GitHub App installations stay connected, but audits on GitHub App projects stop until you connect GitHub again."
                  : "Audits on GitHub App projects need a connected GitHub account. To audit those repos, change the project's source to a personal access token."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busyProvider !== null}>
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={(event) => {
                event.preventDefault();
                void disconnect();
              }}
              disabled={busyProvider !== null}
            >
              {busyProvider ? "Disconnecting..." : "Disconnect account"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

function AccountRow({
  account,
  note,
  disabledReason,
  busy,
  onConnect,
  onDisconnect,
}: {
  account: ConnectedAccount;
  /** A short line under the description, for a surprise the row must explain. */
  note?: string;
  /** Why the server refuses this disconnect; shown under the row only when it does. */
  disabledReason: string;
  busy: boolean;
  onConnect: () => void;
  onDisconnect: () => void;
}) {
  const meta = PROVIDER_META[account.provider];
  const Icon = meta.icon;
  const reasonId = useId();
  // A disabled button takes no hover and no focus, so a tooltip would reach
  // nobody on touch or keyboard: the reason is text on the row instead.
  const blocked = account.connected && !account.canDisconnect;

  return (
    <div className="flex flex-col gap-3 py-3 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between">
      <div className="flex min-w-0 items-start gap-3">
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md border border-border bg-ink-50 text-ink-900 dark:bg-ink-1000 dark:text-ink-50">
          <Icon className="h-4 w-4" />
        </span>
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-semibold">{meta.label}</span>
            <span
              className={cn(
                "rounded-[4px] px-2 py-[2px] font-mono text-[9.5px] font-semibold uppercase tracking-[0.06em]",
                account.connected
                  ? "bg-grade-a/15 text-grade-a"
                  : "bg-muted text-muted-foreground"
              )}
            >
              {account.connected ? "CONNECTED" : "NOT CONNECTED"}
            </span>
          </div>
          <p className="mt-1 text-xs leading-5 text-muted-foreground">
            {meta.description}
          </p>
          {note && (
            <p className="text-xs leading-5 text-muted-foreground">{note}</p>
          )}
          {blocked && (
            <p id={reasonId} className="text-xs leading-5 text-muted-foreground">
              {disabledReason}
            </p>
          )}
        </div>
      </div>

      {account.connected ? (
        <Button
          variant="outline"
          size="sm"
          aria-label={`Disconnect ${meta.label}`}
          aria-describedby={blocked ? reasonId : undefined}
          disabled={!account.canDisconnect || busy}
          onClick={onDisconnect}
        >
          {busy ? "Disconnecting..." : "Disconnect"}
        </Button>
      ) : (
        <Button
          variant="outline"
          size="sm"
          aria-label={`Connect ${meta.label}`}
          onClick={onConnect}
        >
          Connect
        </Button>
      )}
    </div>
  );
}
