"use client";

import { signIn } from "next-auth/react";
import { ExternalLink } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { ChangeSourceModal } from "@/components/redesign/projects/settings/change-source-modal";
import { useProjectRoute } from "@/components/routing/project-route-provider";
import type { ProjectDisconnectReason } from "@/generated/prisma";
import {
  githubAccessErrorAction,
  githubAccessErrorMessage,
} from "@/lib/github/access-error-copy";

interface DisconnectedProject {
  id: string;
  repoType: string;
  repoPath: string;
  installationId?: string | null;
  githubRepoId?: string | null;
  // Null or missing reads as INSTALLATION_REMOVED: a disconnect written before
  // the reason existed came from a removed installation.
  disconnectReason?: ProjectDisconnectReason | null;
}

// Reinstall only where it helps: after a removed installation. A repository
// removed from the installation, or another user's installation, needs a new
// source.
const REASON_COPY: Record<
  ProjectDisconnectReason,
  { title: string; detail: string; reinstall: boolean }
> = {
  INSTALLATION_REMOVED: {
    title: "GitHub App was removed.",
    detail: "Reinstall it or change source before the next audit run.",
    reinstall: true,
  },
  REPO_REMOVED: {
    title: "The GitHub App can no longer read this repository.",
    detail:
      "The repository was removed from the App installation. Change source before the next audit run, also if you add it back on GitHub.",
    reinstall: false,
  },
  INSTALLATION_NOT_OWNED: {
    title: "This project used another user's GitHub App installation.",
    detail:
      "An installation serves only the user who connected it. Change source to your own installation, a token or a folder.",
    reinstall: false,
  },
};

function buildInstallUrl(projectSlug: string, githubAppSlug: string | null | undefined) {
  if (!githubAppSlug) return null;
  const url = new URL(
    `https://github.com/apps/${encodeURIComponent(githubAppSlug)}/installations/new`
  );
  url.searchParams.set("state", `/projects/${projectSlug}`);
  return url.toString();
}

export function DisconnectedBanner({
  project,
  githubAppSlug,
  onSourceUpdated,
}: {
  project: DisconnectedProject;
  githubAppSlug?: string | null;
  onSourceUpdated?: () => void;
}) {
  const { projectSlug } = useProjectRoute();
  const installUrl = buildInstallUrl(projectSlug, githubAppSlug);
  const copy = REASON_COPY[project.disconnectReason ?? "INSTALLATION_REMOVED"];

  return (
    <div className="flex flex-col gap-3 rounded-[12px] border border-amber-500/40 bg-amber-500/10 p-4 sm:flex-row sm:items-center sm:justify-between">
      <div>
        <p className="text-sm font-semibold">{copy.title}</p>
        <p className="mt-1 text-sm text-muted-foreground">{copy.detail}</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {copy.reinstall && (
          <Button asChild variant="outline" disabled={!installUrl}>
            <a href={installUrl ?? "#"}>
              Reinstall
              <ExternalLink className="h-4 w-4" />
            </a>
          </Button>
        )}
        <ChangeSourceModal
          project={project}
          githubAppSlug={githubAppSlug || null}
          onUpdated={onSourceUpdated}
        />
      </div>
    </div>
  );
}

// The GitHub sign-in of the banner and of the refusal toast. It comes back to
// the page it started from.
function connectGithub() {
  signIn("github", {
    callbackUrl: typeof window === "undefined" ? "/projects" : window.location.href,
  });
}

/**
 * The toast of a refused audit launch, re-audit or re-check. A refusal of the
 * GitHub access check (the code is `error`, or `code` on the re-check's source
 * errors) says what to do, with Connect / Reconnect GitHub when a GitHub
 * sign-in fixes it. Any other error shows the server's message, or `fallback`.
 *
 * `githubAppEnabled` is false when the instance has no GitHub App: no GitHub
 * sign-in exists then, so the toast says the App is off and offers no action.
 */
export function toastGithubAccessRefusal(
  data: { error?: string; code?: string } | null | undefined,
  fallback: string,
  { githubAppEnabled }: { githubAppEnabled: boolean }
) {
  const code = data?.code ?? data?.error;
  const message =
    githubAccessErrorMessage(code, { githubAppEnabled }) ?? (data?.error || fallback);
  const action = githubAccessErrorAction(code, { githubAppEnabled });
  if (!action) {
    toast.error(message);
    return;
  }
  // A toast with a button stays long enough to read the sentence and click.
  toast.error(message, { duration: 12_000, action: { label: action, onClick: connectGithub } });
}

/**
 * The owner of a GitHub App project has no GitHub account linked. Every audit
 * checks the owner's GitHub access first, so none can start until the account
 * is linked. Same place and layout as `DisconnectedBanner`.
 */
export function GithubNotLinkedBanner() {
  return (
    <div className="flex flex-col gap-3 rounded-[12px] border border-amber-500/40 bg-amber-500/10 p-4 sm:flex-row sm:items-center sm:justify-between">
      <div>
        <p className="text-sm font-semibold">
          Connect your GitHub account to audit this project.
        </p>
        <p className="mt-1 text-sm text-muted-foreground">
          VibeAudit checks your access to the repository on GitHub before each audit run.
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="outline" onClick={connectGithub}>
          Connect GitHub
        </Button>
      </div>
    </div>
  );
}

/**
 * A GitHub App project on an instance whose GitHub App is off (the
 * GITHUB_APP_* settings were removed). The project reads its repository
 * through the App, so no audit can start, and no GitHub sign-in exists to
 * offer. Same place and layout as `DisconnectedBanner`.
 */
export function GithubAppOffBanner({
  project,
  onSourceUpdated,
}: {
  project: DisconnectedProject;
  onSourceUpdated?: () => void;
}) {
  return (
    <div className="flex flex-col gap-3 rounded-[12px] border border-amber-500/40 bg-amber-500/10 p-4 sm:flex-row sm:items-center sm:justify-between">
      <div>
        <p className="text-sm font-semibold">The GitHub App is off on this instance.</p>
        <p className="mt-1 text-sm text-muted-foreground">
          This project reads its repository through the GitHub App, so no audit can start. Ask
          your admin to turn the GitHub App back on, or change source to a token or a folder.
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <ChangeSourceModal project={project} githubAppSlug={null} onUpdated={onSourceUpdated} />
      </div>
    </div>
  );
}
