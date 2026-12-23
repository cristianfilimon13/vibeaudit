"use client";

import { useEffect, useMemo, useState } from "react";
import { signIn } from "next-auth/react";
import { GitBranch, Info, Loader2 } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";

import {
  parseRetryAfterSeconds,
  tooManyAttemptsMessage,
  useRetryAfter,
} from "@/hooks/use-retry-after";
import { githubAccessErrorAction } from "@/lib/github/access-error-copy";
import { buildInstallUrl } from "@/lib/github/install-url";
import type { GithubAccountState } from "@/lib/github/user-token";

import { AppState } from "./github-integration/app-state";
import { EmptyState } from "./github-integration/empty-state";
import { MixedState } from "./github-integration/mixed-state";
import { PatState } from "./github-integration/pat-state";
import type {
  GithubCallbackCode,
  GithubInstallationsResponse,
  GithubInstallationView,
  PatActions,
  PatFormState,
  TokenStatus,
} from "./github-integration/types";

interface GithubIntegrationCardProps {
  githubAppSlug?: string | null;
  /** The refusal code the install callback put in the URL; null when there is none. */
  githubNotice?: GithubCallbackCode | null;
}

const SETTINGS_RETURN_TO = "/settings#integrations";
// The query parameter that carries the install callback's refusal code.
const NOTICE_PARAM = "github";

// After the install or a GitHub sign-in the user comes back to this exact
// page, without the code of an earlier refusal: it would read as the result
// of the new try.
function currentReturnTo() {
  if (typeof window === "undefined") return SETTINGS_RETURN_TO;
  const url = new URL(window.location.href);
  if (url.searchParams.has(NOTICE_PARAM)) url.searchParams.delete(NOTICE_PARAM);
  return `${url.pathname}${url.search}${url.hash}` || SETTINGS_RETURN_TO;
}

// The GitHub sign-in of Connected accounts: it links the GitHub account to the
// signed-in user, or refreshes its tokens.
function connectGithub() {
  signIn("github", { callbackUrl: currentReturnTo() });
}

// The install callback links an installation only after GitHub confirms the
// user's own GitHub account can see it. Each refusal says why and what to do.
const NOTICE_COPY: Record<GithubCallbackCode, { title: string; detail: string }> = {
  installation_owned: {
    title: "This GitHub App installation belongs to another user of this instance.",
    detail:
      "An installation serves only the user who connected it. To audit its repos, use a personal access token.",
  },
  installation_not_visible: {
    title: "Your GitHub account can't see this installation.",
    detail:
      "VibeAudit links an installation only after GitHub confirms your account can see it. Install the App from the GitHub account you connected here.",
  },
  github_not_linked: {
    title: "Connect your GitHub account to link the installation.",
    detail:
      "VibeAudit links an installation only after GitHub confirms your account can see it. Connect GitHub, then try again.",
  },
  github_reauth_required: {
    title: "Your GitHub sign-in expired.",
    detail: "Reconnect GitHub, then try again.",
  },
  github_unavailable: {
    title: "Couldn't reach GitHub to check the installation.",
    detail: "Nothing was linked. Try again in a moment.",
  },
};

// The refusals whose next step needs the App: a GitHub sign-in, an install, or
// a new try of the install. With the App off none of them exists, so these
// codes show APP_OFF_NOTICE instead. `installation_owned` points to a token,
// which works without the App.
const NEEDS_APP: ReadonlySet<GithubCallbackCode> = new Set([
  "github_not_linked",
  "github_reauth_required",
  "installation_not_visible",
  "github_unavailable",
]);

const APP_OFF_NOTICE = {
  title: "The GitHub App is off on this instance.",
  detail:
    "VibeAudit can't link an installation or check your GitHub account without it. Ask your admin to turn it back on, or use a personal access token.",
};

// Installations, repo lists and GitHub App audits all go through the user's
// own GitHub account, so an account that is missing or expired blocks them.
const ACCOUNT_COPY: Record<
  Exclude<GithubAccountState, "linked">,
  { code: "github_not_linked" | "github_reauth_required"; title: string; detail: string }
> = {
  not_linked: {
    code: "github_not_linked",
    title: "Your GitHub account isn't connected.",
    detail:
      "VibeAudit checks your GitHub access before it lists repos or runs an audit on a GitHub App project.",
  },
  reauth_required: {
    code: "github_reauth_required",
    title: "Your GitHub sign-in expired.",
    detail: "Reconnect GitHub to list repos and run audits on GitHub App projects.",
  },
};

function skippedOwnedByOtherNote(count: number) {
  return count === 1
    ? "1 installation your GitHub account can see belongs to another user of this instance, so it doesn't show here. To audit its repos, use a personal access token."
    : `${count} installations your GitHub account can see belong to another user of this instance, so they don't show here. To audit their repos, use a personal access token.`;
}

export function GithubIntegrationCard({
  githubAppSlug,
  githubNotice = null,
}: GithubIntegrationCardProps) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tokenStatus, setTokenStatus] = useState<TokenStatus | null>(null);
  const [installations, setInstallations] = useState<GithubInstallationView[]>([]);
  const [githubAccount, setGithubAccount] = useState<GithubAccountState | null>(null);
  const [skippedOwnedByOther, setSkippedOwnedByOther] = useState(0);
  const [token, setToken] = useState("");
  const [showPatForm, setShowPatForm] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [removing, setRemoving] = useState(false);
  const { coolingDown, start: startCooldown } = useRetryAfter();

  // The slug is set exactly when the GitHub App is on (the GITHUB_APP_* set
  // is all-or-nothing), so `installUrl === null` means "App off".
  const installUrl = useMemo(
    () => (githubAppSlug ? buildInstallUrl(githubAppSlug, currentReturnTo()) : null),
    [githubAppSlug]
  );

  // Once the notice is on screen, the code leaves the URL (the hash and the
  // other params stay). The Account tab's Connect and a reload reuse the
  // current URL, and the old code would read as the result of the new try.
  // The notice comes from the prop, so it stays for this page view.
  useEffect(() => {
    if (!new URL(window.location.href).searchParams.has(NOTICE_PARAM)) return;
    window.history.replaceState(null, "", currentReturnTo());
  }, []);

  // Runs once, on mount: `loading` starts true and `error` starts empty. The
  // state updates sit in promise callbacks, not after an `await`: the
  // react-hooks lint counts a setState after an `await` in an effect as
  // synchronous.
  useEffect(() => {
    let alive = true;
    Promise.all([
      fetch("/api/user/github-token"),
      fetch("/api/integrations/github/installations"),
    ])
      .then(([tokenRes, installationsRes]) => {
        if (!tokenRes.ok || !installationsRes.ok) {
          throw new Error("Failed to load GitHub integration");
        }
        return Promise.all([
          tokenRes.json() as Promise<TokenStatus>,
          installationsRes.json() as Promise<Partial<GithubInstallationsResponse>>,
        ]);
      })
      .then(
        ([tokenData, installationsData]) => {
          if (!alive) return;
          setTokenStatus(tokenData);
          setInstallations(installationsData.installations ?? []);
          setGithubAccount(installationsData.githubAccount ?? null);
          setSkippedOwnedByOther(installationsData.skippedOwnedByOther ?? 0);
          setLoading(false);
        },
        (loadError: unknown) => {
          if (!alive) return;
          setError(
            loadError instanceof Error
              ? loadError.message
              : "Failed to load GitHub integration"
          );
          setLoading(false);
        }
      );
    return () => {
      alive = false;
    };
  }, []);

  async function handleSave(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!token.trim()) return;
    setSaving(true);
    try {
      const res = await fetch("/api/user/github-token", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: token.trim() }),
      });
      if (res.status === 429) {
        const seconds = parseRetryAfterSeconds(res);
        startCooldown(seconds);
        toast.error(tooManyAttemptsMessage(seconds));
        return;
      }
      const data = await res.json();
      if (!res.ok) {
        toast.error(data.error || "Failed to save token");
        return;
      }
      toast.success(data.login ? `Connected as @${data.login}` : "Token saved");
      setToken("");
      setShowPatForm(false);
      setTokenStatus(data);
    } finally {
      setSaving(false);
    }
  }

  async function handleTest() {
    setTesting(true);
    try {
      const res = await fetch("/api/user/github-token");
      const data = (await res.json()) as TokenStatus;
      setTokenStatus(data);
      if (data.error) {
        toast.error(data.error);
      } else if (data.login) {
        toast.success(`Connected as @${data.login}`);
      }
    } finally {
      setTesting(false);
    }
  }

  async function handleRemove() {
    if (
      !confirm("Remove the GitHub token? Projects using it will fail on next audit.")
    ) {
      return;
    }
    setRemoving(true);
    try {
      const res = await fetch("/api/user/github-token", { method: "DELETE" });
      if (!res.ok) {
        toast.error("Failed to remove token");
        return;
      }
      toast.success("Token removed");
      setTokenStatus({ configured: false, masked: null });
    } finally {
      setRemoving(false);
    }
  }

  const patActions: PatActions = {
    onTest: handleTest,
    onRemove: handleRemove,
    testing,
    removing,
  };

  const patForm: PatFormState = {
    token,
    saving: saving || coolingDown,
    onTokenChange: setToken,
    onSave: handleSave,
  };

  const hasInstallations = installations.length > 0;
  const hasPat = tokenStatus?.configured === true;
  // A GitHub sign-in needs the App: without it the instance has no GitHub
  // provider, so a Connect button would lead nowhere.
  const notice = !githubNotice
    ? null
    : !installUrl && NEEDS_APP.has(githubNotice)
      ? APP_OFF_NOTICE
      : NOTICE_COPY[githubNotice];
  const noticeAction = installUrl ? githubAccessErrorAction(githubNotice) : null;
  // One sign-in button at a time: a notice that offers it already says why.
  const account =
    installUrl && githubAccount && githubAccount !== "linked" && !noticeAction
      ? ACCOUNT_COPY[githubAccount]
      : null;
  const accountAction = account ? githubAccessErrorAction(account.code) : null;

  const sourceState =
    !hasInstallations && !hasPat ? (
      <EmptyState
        installUrl={installUrl}
        showPatForm={showPatForm}
        onShowPatForm={() => setShowPatForm(true)}
        patForm={patForm}
      />
    ) : !hasInstallations && tokenStatus ? (
      <PatState
        status={tokenStatus}
        installUrl={installUrl}
        actions={patActions}
      />
    ) : !hasPat && installUrl ? (
      <AppState installations={installations} installUrl={installUrl} />
    ) : (
      // Installations plus a PAT, or, with the App off, installations
      // left from an earlier setup: the PAT box then holds the only
      // working source (its controls, or the form to add one).
      <MixedState
        installations={installations}
        tokenStatus={hasPat ? tokenStatus : null}
        installUrl={installUrl}
        patActions={patActions}
        patForm={patForm}
      />
    );

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <GitBranch className="h-5 w-5" />
          GitHub integration
        </CardTitle>
        <CardDescription>
          Connect source access for audits, branch lists, and source health.
        </CardDescription>
      </CardHeader>
      <CardContent className="relative space-y-4">
        {/* The install callback's refusal, from the URL: it shows before the
            load. Same layout as the GitHub banners of the project page; only
            the message is announced, the sign-in sits next to it. */}
        {notice && (
          <div className="flex flex-col gap-3 rounded-[12px] border border-amber-500/40 bg-amber-500/10 p-4 sm:flex-row sm:items-center sm:justify-between">
            <div role="status">
              <p className="text-sm font-semibold">{notice.title}</p>
              <p className="mt-1 text-sm text-muted-foreground">{notice.detail}</p>
            </div>
            {noticeAction && (
              <div className="flex flex-wrap items-center gap-2">
                <Button variant="outline" onClick={connectGithub}>
                  {noticeAction}
                </Button>
              </div>
            )}
          </div>
        )}
        {/* Stays mounted: a region that mounts with its text is not announced. It
            is out of the flow, so it adds no gap once it is empty. */}
        <p role="status" className="sr-only">
          {loading ? "Loading GitHub integration..." : null}
        </p>
        {loading ? (
          <div
            aria-hidden="true"
            className="flex items-center text-sm text-muted-foreground"
          >
            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            Loading GitHub integration...
          </div>
        ) : error ? (
          <div
            role="alert"
            className="rounded-lg border border-severity-high/30 bg-severity-high/10 p-3 text-sm text-severity-high"
          >
            {error}
          </div>
        ) : (
          <>
            {account && accountAction && (
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <p className="text-sm font-semibold">{account.title}</p>
                  <p className="mt-1 text-sm text-muted-foreground">{account.detail}</p>
                </div>
                <Button variant="outline" size="sm" onClick={connectGithub}>
                  {accountAction}
                </Button>
              </div>
            )}
            {skippedOwnedByOther > 0 && (
              <div className="flex items-start gap-2 rounded-lg border border-dashed p-3 text-xs text-muted-foreground">
                <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>{skippedOwnedByOtherNote(skippedOwnedByOther)}</span>
              </div>
            )}
            {sourceState}
          </>
        )}
      </CardContent>
    </Card>
  );
}
