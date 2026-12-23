"use client";

import { useId, useState } from "react";
import { signIn } from "next-auth/react";
import { GitBranch } from "lucide-react";
import { toast } from "sonner";

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { FormAlert } from "@/components/ui/form-alert";
import { Input } from "@/components/ui/input";
import {
  InstallationPicker,
  type InstallationChoice,
} from "@/components/redesign/projects/new/installation-picker";
import { InstallationRepoPicker } from "@/components/redesign/projects/new/installation-repo-picker";
import type { PickedRepo } from "@/components/redesign/projects/new/repo-picker";
import {
  type GithubAccessErrorAction,
  githubAccessErrorAction,
  githubAccessErrorMessage,
} from "@/lib/github/access-error-copy";
import { buildInstallUrl } from "@/lib/github/install-url";
import { cn } from "@/lib/utils";

type SourceType = "github_app" | "github_pat" | "filesystem";

interface ProjectSource {
  id: string;
  repoType: string;
  repoPath: string;
  installationId?: string | null;
  githubRepoId?: string | null;
}

// Without the App, an App project can only move to the token or the
// filesystem, so the token is preselected.
function initialSource(repoType: string, appEnabled: boolean): SourceType {
  if (repoType === "github_app") return appEnabled ? "github_app" : "github_pat";
  if (repoType === "filesystem") return "filesystem";
  return "github_pat";
}

// The same options and labels as the source picker on /projects/new: with the
// App off there is no App option and the token leads.
function sourceOptions(appEnabled: boolean): readonly SourceType[] {
  return appEnabled
    ? ["github_app", "github_pat", "filesystem"]
    : ["github_pat", "filesystem"];
}

function sourceLabel(source: SourceType, appEnabled: boolean) {
  if (source === "github_app") return "GitHub App";
  if (source === "github_pat") return appEnabled ? "Advanced PAT" : "GitHub token";
  return "Filesystem";
}

// After the install GitHub sends the user back to the page that opened the
// modal. The dialog content renders only on the client, once it opens.
function installUrlFor(githubAppSlug: string): string {
  const returnTo =
    typeof window === "undefined"
      ? "/projects"
      : `${window.location.pathname}${window.location.search}${window.location.hash}`;
  return buildInstallUrl(githubAppSlug, returnTo);
}

// The GitHub sign-in that fixes an access refusal. It comes back to this page.
function connectGithub() {
  signIn("github", {
    callbackUrl: typeof window === "undefined" ? "/projects" : window.location.href,
  });
}

export function ChangeSourceModal({
  project,
  githubAppSlug,
  onUpdated,
}: {
  project: ProjectSource;
  /** `null` when the GitHub App is off: the App option is then not offered. */
  githubAppSlug: string | null;
  onUpdated?: () => void;
}) {
  const appEnabled = Boolean(githubAppSlug);
  const [open, setOpen] = useState(false);
  const [source, setSource] = useState<SourceType>(() =>
    initialSource(project.repoType, appEnabled)
  );
  const [repoPath, setRepoPath] = useState(project.repoPath);
  const [selectedInstallation, setSelectedInstallation] =
    useState<InstallationChoice | null>(null);
  const [pickedRepo, setPickedRepo] = useState<PickedRepo | null>(null);
  const [saving, setSaving] = useState(false);
  const [inlineError, setInlineError] = useState<string | null>(null);
  const [inlineErrorAction, setInlineErrorAction] = useState<GithubAccessErrorAction | null>(
    null
  );
  const [confirmBlocked, setConfirmBlocked] = useState(false);
  const errorId = `${useId()}-error`;

  // Reset the form on every open, and when the saved source changes while
  // open. React adjusts the state during render here, not in an effect.
  const formKey = open
    ? JSON.stringify([project.repoType, project.repoPath, appEnabled])
    : null;
  const [shownFormKey, setShownFormKey] = useState(formKey);
  if (shownFormKey !== formKey) {
    setShownFormKey(formKey);
    if (formKey !== null) {
      setSource(initialSource(project.repoType, appEnabled));
      setRepoPath(project.repoPath);
      setSelectedInstallation(null);
      setPickedRepo(null);
      setInlineError(null);
      setInlineErrorAction(null);
      setConfirmBlocked(false);
    }
  }

  function chooseSource(nextSource: SourceType) {
    setSource(nextSource);
    setInlineError(null);
    setInlineErrorAction(null);
    setConfirmBlocked(false);
    setSelectedInstallation(null);
    setPickedRepo(null);
    setRepoPath(project.repoPath);
  }

  async function submit() {
    setSaving(true);
    setInlineError(null);
    setInlineErrorAction(null);
    setConfirmBlocked(false);
    try {
      const body =
        source === "github_app"
          ? {
              repoType: "github_app",
              repoPath: pickedRepo?.repoPath,
              installationId: pickedRepo?.installationId,
              githubRepoId: pickedRepo?.githubRepoId,
            }
          : {
              repoType: source,
              repoPath: repoPath.trim(),
            };

      const res = await fetch(`/api/projects/${project.id}/source`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));

      if (!res.ok) {
        if (data.error === "audit_in_progress") {
          setInlineError(
            "An audit is already in progress. Wait for it to finish before changing source."
          );
          setConfirmBlocked(true);
          return;
        }
        if (data.error === "different_repo") {
          setInlineError(
            "Source SWAP only works for the same repository \u2014 create a new project for a different one."
          );
          return;
        }
        // A GitHub App source checks the user's GitHub access live. A refusal
        // is a code; it becomes a sentence and, when a GitHub sign-in fixes
        // it, a Connect / Reconnect button.
        const accessOptions = { context: "source", githubAppEnabled: appEnabled } as const;
        const accessMessage = githubAccessErrorMessage(data.error, accessOptions);
        if (accessMessage) {
          setInlineError(accessMessage);
          setInlineErrorAction(githubAccessErrorAction(data.error, accessOptions));
          return;
        }
        setInlineError(data.error || "Could not update source.");
        return;
      }

      toast.success("Source updated");
      setOpen(false);
      onUpdated?.();
    } finally {
      setSaving(false);
    }
  }

  // An in-progress audit blocks the swap and says nothing about the field. Any
  // other error is about the path or URL, the one field the dialog edits.
  const fieldError = inlineError !== null && !confirmBlocked && source !== "github_app";

  const canConfirm =
    !saving &&
    !confirmBlocked &&
    (source === "github_app" ? pickedRepo !== null : repoPath.trim().length > 0);

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="outline">
          <GitBranch className="h-4 w-4" />
          Change source
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>Change project source</DialogTitle>
          <DialogDescription>
            Pick another connection for the same repository. Next audit may take
            a minute longer while the source is refreshed.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div
            className={cn(
              "grid gap-2",
              appEnabled ? "sm:grid-cols-3" : "sm:grid-cols-2"
            )}
          >
            {sourceOptions(appEnabled).map((option) => (
              <button
                key={option}
                type="button"
                aria-pressed={source === option}
                onClick={() => chooseSource(option)}
                className={cn(
                  "rounded-lg border p-3 text-left text-sm transition-colors hover:border-amber-500/60",
                  source === option && "border-amber-500 bg-amber-500/10"
                )}
              >
                <span className="font-semibold">{sourceLabel(option, appEnabled)}</span>
              </button>
            ))}
          </div>

          {source === "github_app" && githubAppSlug ? (
            <div className="space-y-3">
              {!selectedInstallation ? (
                <InstallationPicker
                  installUrl={installUrlFor(githubAppSlug)}
                  onPick={setSelectedInstallation}
                />
              ) : (
                <InstallationRepoPicker
                  installation={selectedInstallation}
                  onPick={setPickedRepo}
                />
              )}
              {pickedRepo && (
                <p className="rounded-md border bg-muted/30 px-3 py-2 text-sm">
                  Selected {pickedRepo.nameWithOwner}
                </p>
              )}
            </div>
          ) : (
            <label className="grid gap-2">
              <span className="text-sm font-medium">
                {source === "github_pat" ? "Repository URL" : "Repository path"}
              </span>
              <Input
                value={repoPath}
                onChange={(event) => setRepoPath(event.target.value)}
                aria-invalid={fieldError ? true : undefined}
                aria-describedby={fieldError ? errorId : undefined}
                placeholder={
                  source === "github_pat"
                    ? "https://github.com/owner/repo"
                    : "/path/to/project"
                }
              />
            </label>
          )}

          <FormAlert id={errorId}>{inlineError}</FormAlert>
          {inlineErrorAction && (
            // The action is next to the message, not part of the announced alert.
            <div>
              <Button variant="outline" onClick={connectGithub}>
                {inlineErrorAction}
              </Button>
            </div>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => setOpen(false)}>
            Cancel
          </Button>
          <Button onClick={() => void submit()} disabled={!canConfirm}>
            {saving ? "Updating..." : "Confirm source"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
