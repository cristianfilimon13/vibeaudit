"use client";

import { useId, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { signIn } from "next-auth/react";
import { Check, ChevronLeft, Play } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { FormAlert } from "@/components/ui/form-alert";
import { Input } from "@/components/ui/input";
import {
  EngineSelectorAdmin,
  type AuditEngineOption,
} from "@/components/projects/engine-selector-admin";
import { DuplicateBanner } from "@/components/redesign/projects/new/duplicate-banner";
import { FilesystemBrowser } from "@/components/redesign/projects/new/filesystem-browser";
import {
  InstallationPicker,
  type InstallationChoice,
} from "@/components/redesign/projects/new/installation-picker";
import { InstallationRepoPicker } from "@/components/redesign/projects/new/installation-repo-picker";
import { RepoForm, type RepoFormValues } from "@/components/redesign/projects/new/repo-form";
import { RepoPicker, type PickedRepo } from "@/components/redesign/projects/new/repo-picker";
import { RepoPreview } from "@/components/redesign/projects/new/repo-preview";
import {
  SourcePicker,
  type FilesystemSource,
  type ProjectSourceChoice,
} from "@/components/redesign/projects/new/source-picker";
import { useFocusOnChange } from "@/hooks/use-focus-on-change";
import { OPENROUTER_MODELS } from "@/lib/audit/openrouter-models";
import {
  type GithubAccessErrorAction,
  githubAccessErrorAction,
  githubAccessErrorMessage,
} from "@/lib/github/access-error-copy";
import { buildInstallUrl } from "@/lib/github/install-url";
import { isGithubRepoType } from "@/lib/schemas/project";
import { cn } from "@/lib/utils";

/** The GitHub install sends the user back here, to step 1 of the wizard. */
const INSTALL_RETURN_TO = "/projects/new";

// The GitHub sign-in that fixes an access refusal on create. It comes back to
// this page.
function connectGithub() {
  signIn("github", {
    callbackUrl: typeof window === "undefined" ? INSTALL_RETURN_TO : window.location.href,
  });
}

/**
 * A step heading is a focus target, not a tab stop: it takes focus from code
 * after a step change. The ring shows for keyboard users only.
 */
const STEP_HEADING_FOCUS = "outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50";

const initialValues: RepoFormValues = {
  name: "",
  branch: "main",
  monthlyUsdCap: "",
  useByok: false,
};

function WizardStepItem({
  number,
  label,
  subtitle,
  state,
  isLast,
}: {
  number: number;
  label: string;
  subtitle?: string;
  state: "completed" | "active" | "upcoming";
  isLast?: boolean;
}) {
  // The badge shows the state by icon and colour; `aria-current` and the
  // sr-only suffix give the same state to a screen reader.
  return (
    <li aria-current={state === "active" ? "step" : undefined}>
      <div className="flex items-start gap-3">
        <div
          aria-hidden="true"
          className={cn(
            "mt-px flex h-5 w-5 flex-shrink-0 items-center justify-center rounded-full text-[10px] font-bold",
            state === "completed" &&
              "bg-[var(--grade-a)] text-white",
            state === "active" &&
              "bg-ink-1000 text-ink-0 dark:bg-ink-50 dark:text-ink-1000",
            state === "upcoming" &&
              "border border-ink-400 text-muted-foreground dark:border-ink-600"
          )}
        >
          {state === "completed" ? (
            <Check className="h-2.5 w-2.5" />
          ) : (
            number
          )}
        </div>
        <div className="pt-px">
          <p
            className={cn(
              "text-[13px] font-medium leading-none",
              state === "upcoming" && "text-muted-foreground"
            )}
          >
            {label}
            {state !== "active" && <span className="sr-only"> ({state})</span>}
          </p>
          {subtitle && (
            <p className="mt-0.5 text-[11px] text-muted-foreground">{subtitle}</p>
          )}
        </div>
      </div>
      {!isLast && (
        <div className="ml-[9px] my-1.5 h-5 w-px border-l border-dashed border-ink-400/40 dark:border-ink-600/40" />
      )}
    </li>
  );
}

function sourceLabel(source: ProjectSourceChoice | null, githubAppEnabled: boolean) {
  if (source === "github_app") return "GitHub App";
  if (source === "github_pat") return githubAppEnabled ? "Advanced PAT" : "GitHub token";
  if (source === "filesystem") return "Filesystem";
  return "Choose source";
}

export function NewProjectClient({
  filesystem,
  hasGithubApp,
  githubAppSlug,
  canCreateGithubApp,
  engineChoice,
  autoStartEnabled,
}: {
  filesystem: FilesystemSource;
  hasGithubApp: boolean;
  /** `null` when the instance has no GitHub App: the PAT then leads. */
  githubAppSlug: string | null;
  canCreateGithubApp: boolean;
  /** Super-admin only: the engine picker of the first audit. `null` hides it. */
  engineChoice: { defaultEngine: AuditEngineOption } | null;
  /** `AUDIT_AUTO_START_ENABLED`. Off, the server never starts a run on create. */
  autoStartEnabled: boolean;
}) {
  const filesystemRoot = filesystem.enabled ? filesystem.root : null;
  const githubAppEnabled = githubAppSlug !== null;
  const installUrl =
    githubAppSlug !== null ? buildInstallUrl(githubAppSlug, INSTALL_RETURN_TO) : null;
  const router = useRouter();
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [source, setSource] = useState<ProjectSourceChoice | null>(null);
  const [selectedInstallation, setSelectedInstallation] =
    useState<InstallationChoice | null>(null);
  const [filesystemPath, setFilesystemPath] = useState("");
  // The last path picked in the folder browser. A picked path goes to the
  // server byte for byte (a folder name may end in a space); a typed one is trimmed.
  const [browserPickedPath, setBrowserPickedPath] = useState<string | null>(null);
  const [pickedRepo, setPickedRepo] = useState<PickedRepo | null>(null);
  const [formValues, setFormValues] = useState<RepoFormValues>(initialValues);
  // The folder whose form already set a branch. Back unmounts the form; on
  // Continue with the same folder it keeps that branch instead of HEAD.
  const [branchSetForFolder, setBranchSetForFolder] = useState<string | null>(null);
  // The folder whose branch list has loaded. Until then the branch may still be
  // "main" or the last one, so Create stays off.
  const [branchesSettledFor, setBranchesSettledFor] = useState<string | null>(null);
  const [engine, setEngine] = useState<AuditEngineOption>(
    engineChoice?.defaultEngine ?? "claude_cli"
  );
  const [engineModel, setEngineModel] = useState<string>(OPENROUTER_MODELS[0]?.id ?? "");
  // Which button is busy: "save" creates the project, "run" also starts the first audit.
  const [submitting, setSubmitting] = useState<"save" | "run" | null>(null);
  const [duplicateState, setDuplicateState] = useState<{
    existingSlug: string;
    existingName: string;
    /** The button that got the warning, so the banner's confirm repeats it. */
    run: boolean;
  } | null>(null);
  // The last error of the current step. A toast fades and sits away from the
  // field, so the same message also stays on screen, announced and linked.
  const [formError, setFormError] = useState<string | null>(null);
  // The GitHub sign-in that fixes `formError`, if one does. Shown only while
  // `formError` is: every new error sets it again.
  const [formErrorAction, setFormErrorAction] = useState<GithubAccessErrorAction | null>(null);
  const formErrorId = useId();
  // Each step swaps its content, and the control that held focus unmounts. The
  // heading of the new step takes focus. Picking an installation also swaps the
  // content inside step 2, so it counts as a change.
  const stepHeadingRef = useRef<HTMLHeadingElement>(null);
  useFocusOnChange(stepHeadingRef, `${step}:${selectedInstallation?.id ?? ""}`);

  function showError(message: string, action: GithubAccessErrorAction | null = null) {
    setFormError(message);
    setFormErrorAction(action);
    if (!action) {
      toast.error(message);
      return;
    }
    // A toast with a button stays long enough to read the sentence and click.
    toast.error(message, { duration: 12_000, action: { label: action, onClick: connectGithub } });
  }

  function handlePick(repo: PickedRepo) {
    setPickedRepo(repo);
    setDuplicateState(null);
    setFormError(null);
    setBranchesSettledFor(null);
    setFormValues((current) => ({
      ...current,
      name: current.name || repo.name,
      branch: repo.defaultBranch || current.branch,
    }));
    setStep(3);
  }

  function handleSourceSelect(nextSource: ProjectSourceChoice) {
    setSource(nextSource);
    setSelectedInstallation(null);
    setPickedRepo(null);
    setDuplicateState(null);
    setFormError(null);
    setFilesystemPath("");
    setBrowserPickedPath(null);
    setFormValues(initialValues);
    setBranchSetForFolder(null);
    setStep(2);
  }

  function handleBrowserPick(path: string) {
    setFilesystemPath(path);
    setBrowserPickedPath(path);
    setFormError(null);
  }

  function handleFilesystemContinue() {
    const path =
      filesystemPath === browserPickedPath ? filesystemPath : filesystemPath.trim();
    setFormError(null);
    if (!path.trim()) {
      showError("Enter a repository path");
      return;
    }
    const name = path.split("/").filter(Boolean).at(-1) ?? "Local project";
    handlePick({
      name,
      nameWithOwner: path,
      repoPath: path,
      defaultBranch: formValues.branch || "main",
      language: null,
      sizeKb: 0,
      updatedAt: null,
      stars: 0,
      repoType: "filesystem",
    });
  }

  function goBackToRepos() {
    setStep(2);
    setPickedRepo(null);
    setDuplicateState(null);
    setFormError(null);
  }

  async function submit({ run, confirmDuplicate = false }: {
    run: boolean;
    confirmDuplicate?: boolean;
  }) {
    if (!pickedRepo) return;

    setFormError(null);
    if (pickedRepo.sizeKb > 2_097_152) {
      showError("Repository exceeds 2 GB limit");
      return;
    }

    // The engine is a choice for the first audit only, so Save sends none.
    const engineFields =
      run && engineChoice
        ? { engine, ...(engine === "openrouter" ? { engineModel } : {}) }
        : {};

    setSubmitting(run ? "run" : "save");
    try {
      let res: Response;
      try {
        res = await fetch("/api/projects", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            name: formValues.name.trim(),
            repoPath: pickedRepo.repoPath,
            repoType: pickedRepo.repoType ?? "github_pat",
            installationId: pickedRepo.installationId,
            githubRepoId: pickedRepo.githubRepoId,
            branch: formValues.branch,
            sizeKb: pickedRepo.sizeKb,
            autoStartFirstAudit: run,
            ...engineFields,
            useByok: formValues.useByok,
            monthlyUsdCap: formValues.monthlyUsdCap
              ? Number(formValues.monthlyUsdCap)
              : undefined,
            confirmDuplicate,
          }),
        });
      } catch {
        showError("Network error while creating project — try again");
        return;
      }
      const data = await res.json().catch(() => ({}));

      if (!res.ok) {
        // A GitHub App project checks the user's GitHub access live. A
        // refusal is a code; it becomes a sentence and, when a GitHub sign-in
        // fixes it, a Connect / Reconnect action.
        const accessOptions = { context: "source", githubAppEnabled } as const;
        const accessMessage = githubAccessErrorMessage(data.error, accessOptions);
        if (accessMessage) {
          showError(accessMessage, githubAccessErrorAction(data.error, accessOptions));
          return;
        }
        showError(data.error || "Could not create project");
        return;
      }

      if (data.warning === "duplicate_repo") {
        setDuplicateState({
          existingSlug: data.existingSlug,
          existingName: data.existingName,
          run,
        });
        return;
      }

      const href =
        typeof data.runSlug === "string" && data.runSlug.length > 0
          ? `/projects/${data.slug}/runs/${data.runSlug}`
          : `/projects/${data.slug}`;
      router.push(href);
      // A client navigation keeps the (dashboard) layout, so the sidebar would
      // still list the projects from before the create. The router queues this
      // refresh after the push, so it re-renders the layout for the new URL.
      router.refresh();
    } finally {
      setSubmitting(null);
    }
  }

  // A picked repo without a repoType is a PAT repo: the submit defaults it.
  const pickedIsFilesystem =
    !!pickedRepo && !isGithubRepoType(pickedRepo.repoType ?? "github_pat");

  const createDisabled =
    !pickedRepo ||
    pickedRepo.sizeKb > 2_097_152 ||
    formValues.name.trim().length === 0 ||
    (pickedIsFilesystem && branchesSettledFor !== pickedRepo.repoPath);

  return (
    <div className="space-y-6">
      {/* Page header */}
      <div className="flex flex-col gap-4 md:flex-row md:items-start">
        <div className="md:flex-1">
          <div className="mb-2 flex items-center gap-1 font-mono text-[11px] text-muted-foreground">
            <ChevronLeft className="h-3 w-3" />
            <Link href="/projects" className="transition-colors hover:text-foreground">
              Projects
            </Link>
            <span>/</span>
            <span className="text-foreground">New project</span>
          </div>
          <h1 className="text-3xl font-semibold tracking-tight-2">Add a project</h1>
          <p className="mt-1.5 max-w-xl text-sm text-muted-foreground">
            Connect a codebase. We&apos;ll scan it across 16 domains and grade it.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 pt-1 md:flex-shrink-0">
          <Button variant="ghost" onClick={() => router.push("/projects")}>
            Cancel
          </Button>
          <Button
            variant="outline"
            onClick={() => void submit({ run: false })}
            disabled={createDisabled || submitting !== null}
          >
            {submitting === "save" ? "Saving…" : "Save"}
          </Button>
          {autoStartEnabled && (
            <Button
              onClick={() => void submit({ run: true })}
              disabled={createDisabled || submitting !== null}
            >
              <Play className="mr-2 h-4 w-4" />
              {submitting === "run" ? "Saving…" : "Save & run"}
            </Button>
          )}
        </div>
      </div>

      {/* Wizard body */}
      <div className="flex flex-col gap-6 md:flex-row">
        {/* Setup steps: beside the form, or above it on a narrow screen */}
        <aside className="w-full md:w-[180px] md:flex-shrink-0">
          <p
            id="wizard-steps-label"
            className="mb-4 font-mono text-[10px] font-semibold uppercase tracking-[0.08em] text-muted-foreground"
          >
            Setup
          </p>

          <ol aria-labelledby="wizard-steps-label">
            <WizardStepItem
              number={1}
              label="Pick source"
              subtitle={sourceLabel(source, githubAppEnabled)}
              state={step > 1 ? "completed" : "active"}
            />
            <WizardStepItem
              number={2}
              label={source === "github_app" ? "Pick installation" : "Pick repository"}
              subtitle={step > 1 ? "Browse and select" : undefined}
              state={step > 2 ? "completed" : step === 2 ? "active" : "upcoming"}
            />
            <WizardStepItem
              number={3}
              label="Confirm scope"
              state={step === 3 ? "active" : "upcoming"}
              isLast
            />
          </ol>

          {/* TIP */}
          <div className="mt-6 border-t border-dashed pt-5">
            <p className="font-mono text-[10px] font-semibold uppercase tracking-[0.08em] text-amber-700 dark:text-amber-400">
              Tip
            </p>
            <p className="mt-2 text-[11.5px] leading-relaxed text-ink-600 dark:text-ink-400">
              The first audit creates a baseline. Re-runs are tracked side-by-side so you see
              the trend across releases.
            </p>
          </div>
        </aside>

        {/* Right content */}
        <div className="min-w-0 flex-1">
          {step === 1 && (
            <>
              <div className="mb-5">
                <p className="font-mono text-[10px] font-semibold uppercase tracking-[0.1em] text-amber-700 dark:text-amber-400">
                  Step 1 of 3
                </p>
                <h2
                  ref={stepHeadingRef}
                  tabIndex={-1}
                  className={cn("mt-1 text-xl font-semibold tracking-tight", STEP_HEADING_FOCUS)}
                >
                  Pick a source
                </h2>
                {githubAppEnabled && (
                  <p className="mt-1 text-sm text-muted-foreground">
                    GitHub App is the usual path. PAT stays available for edge cases.
                  </p>
                )}
              </div>
              <SourcePicker
                filesystem={filesystem}
                hasGithubApp={hasGithubApp}
                githubAppEnabled={githubAppEnabled}
                canCreateGithubApp={canCreateGithubApp}
                onSelect={handleSourceSelect}
              />
            </>
          )}

          {step === 2 && (
            <>
              <div className="mb-5">
                <p className="font-mono text-[10px] font-semibold uppercase tracking-[0.1em] text-amber-700 dark:text-amber-400">
                  Step 2 of 3
                </p>
                <h2
                  ref={stepHeadingRef}
                  tabIndex={-1}
                  className={cn("mt-1 text-xl font-semibold tracking-tight", STEP_HEADING_FOCUS)}
                >
                  {source === "github_app"
                    ? selectedInstallation
                      ? "Select a GitHub repository"
                      : "Select a GitHub installation"
                    : source === "filesystem"
                      ? "Pick a repository folder"
                      : "Select a GitHub repository"}
                </h2>
                <p className="mt-1 text-sm text-muted-foreground">
                  {source === "github_app"
                    ? "Repos available through your GitHub App installation"
                    : source === "filesystem"
                      ? `Browse the folders inside ${filesystemRoot ?? "FS_PROJECT_ROOT"}, or type an absolute path.`
                      : "Repos your token can access"}
                </p>
              </div>
              {source === "github_app" && !selectedInstallation && (
                <InstallationPicker
                  installUrl={installUrl}
                  onPick={setSelectedInstallation}
                />
              )}
              {source === "github_app" && selectedInstallation && (
                <InstallationRepoPicker
                  installation={selectedInstallation}
                  onPick={handlePick}
                />
              )}
              {source === "github_pat" && <RepoPicker onPick={handlePick} />}
              {source === "filesystem" && (
                <section className="grid gap-4 rounded-[12px] border bg-card p-5">
                  <FilesystemBrowser
                    selectedPath={filesystemPath}
                    onSelect={handleBrowserPick}
                  />
                  <label htmlFor="filesystem-repository-path" className="grid gap-2">
                    <span className="text-sm font-medium">Repository path</span>
                    <Input
                      id="filesystem-repository-path"
                      value={filesystemPath}
                      onChange={(event) => {
                        setFilesystemPath(event.target.value);
                        setFormError(null);
                      }}
                      aria-invalid={formError ? true : undefined}
                      aria-describedby={formError ? formErrorId : undefined}
                      placeholder={`${(filesystemRoot ?? "/path/to").replace(/\/+$/, "")}/my-repo`}
                    />
                  </label>
                  <FormAlert id={formErrorId}>{formError}</FormAlert>
                  <Button
                    type="button"
                    className="justify-self-start"
                    onClick={handleFilesystemContinue}
                  >
                    Continue
                  </Button>
                </section>
              )}
            </>
          )}

          {step === 3 && pickedRepo && (
            <>
              <div className="mb-5 flex items-start justify-between gap-4">
                <div>
                  <p className="font-mono text-[10px] font-semibold uppercase tracking-[0.1em] text-amber-700 dark:text-amber-400">
                    Step 3 of 3
                  </p>
                  <h2
                    ref={stepHeadingRef}
                    tabIndex={-1}
                    className={cn("mt-1 text-xl font-semibold tracking-tight", STEP_HEADING_FOCUS)}
                  >
                    Confirm scope
                  </h2>
                  <p className="mt-1 text-sm text-muted-foreground">
                    Review details and name your project.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={goBackToRepos}
                  className="flex-shrink-0 font-mono text-[11px] text-muted-foreground transition-colors hover:text-foreground"
                >
                  ← back to repos
                </button>
              </div>

              <FormAlert id={formErrorId} className="mb-5">
                {formError}
              </FormAlert>
              {formError && formErrorAction && (
                // The action is next to the message, not part of the announced alert.
                <div className="mb-5">
                  <Button variant="outline" onClick={connectGithub}>
                    {formErrorAction}
                  </Button>
                </div>
              )}

              {duplicateState && (
                <DuplicateBanner
                  existingSlug={duplicateState.existingSlug}
                  existingName={duplicateState.existingName}
                  repoPath={pickedRepo.repoPath}
                  onConfirm={() =>
                    void submit({ run: duplicateState.run, confirmDuplicate: true })
                  }
                />
              )}

              <div className="grid gap-5 lg:grid-cols-[1.1fr_0.9fr]">
                <RepoPreview repo={pickedRepo} />
                <RepoForm
                  repo={pickedRepo}
                  values={formValues}
                  keepBranch={
                    pickedIsFilesystem && branchSetForFolder === pickedRepo.repoPath
                  }
                  onChange={(patch) => {
                    if (patch.branch !== undefined && pickedIsFilesystem) {
                      setBranchSetForFolder(pickedRepo.repoPath);
                    }
                    setFormValues((current) => ({ ...current, ...patch }));
                  }}
                  onBranchesSettled={() => setBranchesSettledFor(pickedRepo.repoPath)}
                  engineField={
                    engineChoice && autoStartEnabled ? (
                      <div className="grid gap-2">
                        <EngineSelectorAdmin
                          value={engine}
                          model={engineModel}
                          onChange={setEngine}
                          onModelChange={setEngineModel}
                        />
                        <p className="text-xs text-muted-foreground">
                          Only Save &amp; run uses this engine. Later runs pick their
                          engine on the project page.
                        </p>
                      </div>
                    ) : undefined
                  }
                  estimateEngine={
                    engineChoice && autoStartEnabled
                      ? {
                          engine,
                          engineModel: engine === "openrouter" ? engineModel : undefined,
                        }
                      : undefined
                  }
                />
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
