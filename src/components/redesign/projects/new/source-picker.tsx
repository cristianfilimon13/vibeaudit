"use client";

import { Folder, GitBranch, KeyRound } from "lucide-react";

import { cn } from "@/lib/utils";

export type ProjectSourceChoice = "github_app" | "filesystem" | "github_pat";

/** Whether the Filesystem source is on, and if not, which setting stops it. */
export type FilesystemSource =
  | { enabled: true; root: string }
  | { enabled: false; reason: "disabled" | "no_root" };

const PAT_DESCRIPTION = "Paste a personal access token, then pick a repo.";

function filesystemDescription(filesystem: FilesystemSource): string {
  if (filesystem.enabled) return `Audit a local repo inside ${filesystem.root}.`;
  if (filesystem.reason === "no_root") {
    return "Set FS_PROJECT_ROOT to the folder that holds your repos, then restart VibeAudit.";
  }
  return "ALLOW_FILESYSTEM_PROJECTS is false. Set it to true, then restart VibeAudit.";
}

export function SourcePicker({
  filesystem,
  hasGithubApp,
  githubAppEnabled,
  canCreateGithubApp,
  onSelect,
}: {
  filesystem: FilesystemSource;
  hasGithubApp: boolean;
  /** The instance has a GitHub App. Off, the App card is not shown and the PAT leads. */
  githubAppEnabled: boolean;
  /** The user may create the instance's GitHub App (super-admin, App off). */
  canCreateGithubApp: boolean;
  onSelect: (source: ProjectSourceChoice) => void;
}) {
  const filesystemOption = (
    <SourceOption
      source="filesystem"
      title="Filesystem"
      description={filesystemDescription(filesystem)}
      icon={Folder}
      disabled={!filesystem.enabled}
      onClick={() => onSelect("filesystem")}
    />
  );

  if (!githubAppEnabled) {
    return (
      <div className="space-y-3">
        <section className="grid gap-3 md:grid-cols-2">
          <SourceOption
            source="github_pat"
            title="GitHub token"
            description={PAT_DESCRIPTION}
            icon={KeyRound}
            onClick={() => onSelect("github_pat")}
          />
          {filesystemOption}
        </section>
        {/* A full page load, not a client navigation: Settings picks its tab
            from the URL hash on load, and a client navigation renders the page
            before the hash is in the URL, so it would open the Account tab. */}
        {canCreateGithubApp && (
          <p className="text-sm text-muted-foreground">
            <a
              href="/settings#integrations"
              className="font-medium text-foreground underline underline-offset-4"
            >
              Set up a GitHub App
            </a>
          </p>
        )}
      </div>
    );
  }

  return (
    <section className="grid gap-3 md:grid-cols-3">
      <SourceOption
        source="github_app"
        title="GitHub App"
        description={
          hasGithubApp
            ? "Pick from installed repos and keep source health in sync."
            : "Install the App once, then pick repos without long-lived tokens."
        }
        icon={GitBranch}
        primary
        onClick={() => onSelect("github_app")}
      />
      {filesystemOption}
      <SourceOption
        source="github_pat"
        title="Advanced: PAT"
        description={PAT_DESCRIPTION}
        icon={KeyRound}
        onClick={() => onSelect("github_pat")}
      />
    </section>
  );
}

function SourceOption({
  source,
  title,
  description,
  icon: Icon,
  primary,
  disabled,
  onClick,
}: {
  source: ProjectSourceChoice;
  title: string;
  description: string;
  icon: React.ComponentType<{ className?: string }>;
  primary?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      data-source={source}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "flex min-h-40 cursor-pointer flex-col items-start gap-3 rounded-[12px] border bg-card p-4 text-left transition-colors hover:border-amber-500/60 disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:border-border",
        primary && "border-amber-500/50 bg-amber-500/5",
      )}
    >
      <span className="flex h-9 w-9 items-center justify-center rounded-md border bg-background">
        <Icon className="h-4 w-4" />
      </span>
      <span className="text-sm font-semibold">{title}</span>
      <span className="text-sm leading-6 text-muted-foreground">
        {description}
      </span>
      {primary && (
        <span className="mt-auto font-mono text-[10px] font-semibold uppercase tracking-[0.08em] text-amber-600 dark:text-amber-400">
          Recommended
        </span>
      )}
    </button>
  );
}
