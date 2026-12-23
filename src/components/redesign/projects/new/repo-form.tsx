"use client";

import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { FormAlert } from "@/components/ui/form-alert";
import { Input } from "@/components/ui/input";
import { AdvancedSection } from "./advanced-section";
import type { PickedRepo } from "./repo-picker";

export interface RepoFormValues {
  name: string;
  branch: string;
  monthlyUsdCap: string;
  useByok: boolean;
}

export function RepoForm({
  repo,
  values,
  onChange,
  keepBranch = false,
  onBranchesSettled,
  engineField,
  estimateEngine,
}: {
  repo: PickedRepo;
  values: RepoFormValues;
  onChange: (patch: Partial<RepoFormValues>) => void;
  /**
   * Filesystem only. The form already set a branch for this folder, and Back →
   * Continue mounts it again. Keep `values.branch` while the folder still has
   * it, instead of selecting the checked-out branch.
   */
  keepBranch?: boolean;
  /**
   * Filesystem only. Called once the folder's branch list has loaded or failed.
   * Until then `values.branch` may still be a stale value, not the folder's.
   */
  onBranchesSettled?: () => void;
  /** The engine picker of the first audit. Only a super-admin gets one. */
  engineField?: ReactNode;
  /** The engine the picker holds, so Advanced estimates that engine's cost. */
  estimateEngine?: { engine: string; engineModel?: string };
}) {
  const [branches, setBranches] = useState<string[]>([]);
  const [branchSearch, setBranchSearch] = useState("");
  const [branchLoadFailed, setBranchLoadFailed] = useState(false);
  // The branch list could not load and the user needs the reason. The toast
  // fades, so the message also stays beside the branch field.
  const [branchError, setBranchError] = useState<string | null>(null);
  const branchErrorId = useId();

  // Hold onChange in a ref so the branch-fetch effect doesn't refire on every parent
  // re-render (the parent passes an inline lambda whose identity changes constantly).
  const onChangeRef = useRef(onChange);
  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);
  const onBranchesSettledRef = useRef(onBranchesSettled);
  useEffect(() => {
    onBranchesSettledRef.current = onBranchesSettled;
  }, [onBranchesSettled]);

  // Read when the folder's branches arrive, not as fetch-effect deps: a change
  // to either must not fetch the branches again.
  const keptBranchRef = useRef<string | null>(keepBranch ? values.branch : null);
  useEffect(() => {
    keptBranchRef.current = keepBranch ? values.branch : null;
  }, [keepBranch, values.branch]);

  // Tracks whether we've already auto-filled the default branch for this repo so we
  // don't overwrite user edits on subsequent renders.
  const branchAutoSetRef = useRef(false);

  useEffect(() => {
    // New repo picked — reset auto-fill flag so the next fetch can set the default.
    branchAutoSetRef.current = false;
  }, [repo.repoPath]);

  useEffect(() => {
    let active = true;
    if (repo.repoType === "filesystem") {
      // The working copy of a git folder is a clone of the project's branch, so
      // offer only the folder's own branches, its checked-out one first. A
      // folder without git keeps the free input: its copy ignores the branch.
      void fetch(
        `/api/projects/discover/filesystem/branches?path=${encodeURIComponent(repo.repoPath)}`
      )
        .then(async (res) => {
          const data = (await res.json().catch(() => ({}))) as {
            isGitRepo?: boolean;
            branches?: string[];
            defaultBranch?: string | null;
          };
          if (!active) return;
          const folderBranches = data.branches ?? [];
          if (!res.ok || !data.isGitRepo || folderBranches.length === 0) {
            setBranches([]);
            setBranchLoadFailed(true);
            onBranchesSettledRef.current?.();
            return;
          }
          setBranchLoadFailed(false);
          setBranches(folderBranches);
          if (!branchAutoSetRef.current) {
            branchAutoSetRef.current = true;
            const kept = keptBranchRef.current;
            if (kept === null || !folderBranches.includes(kept)) {
              onChangeRef.current({ branch: data.defaultBranch ?? folderBranches[0] });
            }
          }
          onBranchesSettledRef.current?.();
        })
        .catch(() => {
          if (!active) return;
          setBranchLoadFailed(true);
          onBranchesSettledRef.current?.();
        });
      return () => {
        active = false;
      };
    }
    if (repo.branchOptions) {
      queueMicrotask(() => {
        if (!active) return;
        setBranchLoadFailed(false);
        setBranches(repo.branchOptions ?? []);
        if (!branchAutoSetRef.current) {
          branchAutoSetRef.current = true;
          onChangeRef.current({ branch: repo.defaultBranch });
        }
      });
      return () => {
        active = false;
      };
    }

    void fetch(
      `/api/projects/discover/github/branches?url=${encodeURIComponent(repo.repoPath)}`
    )
      .then(async (res) => {
        const data = (await res.json().catch(() => ({}))) as {
          branches?: string[];
          defaultBranch?: string;
          error?: string;
          code?: string;
        };
        if (!active) return;
        if (!res.ok) {
          setBranchLoadFailed(true);
          if (data.code !== "NO_GITHUB_TOKEN") {
            const message = data.error || "Could not load branches";
            setBranchError(message);
            toast.error(message);
          }
          return;
        }
        setBranchLoadFailed(false);
        setBranchError(null);
        setBranches(data.branches ?? []);
        if (!branchAutoSetRef.current) {
          branchAutoSetRef.current = true;
          const fallback = data.defaultBranch || repo.defaultBranch;
          if (fallback) {
            onChangeRef.current({ branch: fallback });
          }
        }
      })
      .catch(() => {
        if (active) setBranchLoadFailed(true);
      });
    return () => {
      active = false;
    };
  }, [repo.branchOptions, repo.defaultBranch, repo.repoPath, repo.repoType]);

  const visibleBranches = useMemo(() => {
    if (!branchSearch.trim()) return branches;
    return branches.filter((branch) =>
      branch.toLowerCase().includes(branchSearch.trim().toLowerCase())
    );
  }, [branchSearch, branches]);

  // Always pin the currently selected branch as an option, even when the search filter
  // would otherwise hide it. Without this, native <select> renders empty / auto-picks
  // the first option inconsistently across browsers.
  const branchOptions = useMemo(() => {
    const seen = new Set<string>();
    const options: string[] = [];
    const push = (value: string | undefined | null) => {
      if (!value || seen.has(value)) return;
      seen.add(value);
      options.push(value);
    };
    push(values.branch);
    for (const branch of visibleBranches) push(branch);
    if (options.length === 0) push(repo.defaultBranch);
    return options;
  }, [repo.defaultBranch, values.branch, visibleBranches]);

  return (
    <section className="grid gap-4 rounded-[12px] border bg-card p-5">
      <label htmlFor="project-name" className="grid gap-2">
        <span className="text-sm font-medium">Project name</span>
        <Input
          id="project-name"
          value={values.name}
          onChange={(event) => onChange({ name: event.target.value })}
          placeholder="Project name"
        />
      </label>

      {branchLoadFailed ? (
        <div className="grid gap-2">
          <label htmlFor="project-branch" className="grid gap-2">
            <span className="text-sm font-medium">Branch</span>
            <Input
              id="project-branch"
              value={values.branch}
              onChange={(event) => onChange({ branch: event.target.value })}
              aria-describedby={branchError ? branchErrorId : undefined}
              placeholder="main"
            />
          </label>
          <FormAlert id={branchErrorId}>{branchError}</FormAlert>
        </div>
      ) : (
        <div className="grid gap-2">
          <span className="text-sm font-medium">Branch</span>
          {branches.length > 50 && (
            <Input
              value={branchSearch}
              onChange={(event) => setBranchSearch(event.target.value)}
              placeholder="Search branches"
              aria-label="Search branches"
            />
          )}
          <select
            value={values.branch}
            onChange={(event) => onChange({ branch: event.target.value })}
            className="h-10 rounded-md border bg-background px-3 text-sm"
            aria-label="Branch"
          >
            {branchOptions.map((branch) => (
              <option key={branch} value={branch}>
                {branch}
              </option>
            ))}
          </select>
        </div>
      )}

      {engineField}

      <AdvancedSection
        values={{
          monthlyUsdCap: values.monthlyUsdCap,
          useByok: values.useByok,
        }}
        onChange={onChange}
        engine={estimateEngine?.engine}
        engineModel={estimateEngine?.engineModel}
      />
    </section>
  );
}
