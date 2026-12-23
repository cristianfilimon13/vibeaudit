"use client";

import { useEffect, useId, useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { FormAlert } from "@/components/ui/form-alert";
import {
  projectCreateSchema,
  projectEditFormSchema,
  type ProjectCreateInput,
  type ProjectEditFormInput,
} from "@/lib/schemas/project";

type SavedProject = { id: string; slug?: string | null };

interface ProjectFormCommonProps {
  onSuccess?: (project: SavedProject) => void;
  onCancel?: () => void;
}

interface ProjectCreateFormProps extends ProjectFormCommonProps {
  mode?: "create";
  defaultValues?: Partial<ProjectCreateInput>;
}

// Edit mode changes only name, branch and description. The source changes
// through Change source, BYOK through its own card.
interface ProjectEditFormProps extends ProjectFormCommonProps {
  mode: "edit";
  projectId: string;
  defaultValues?: Partial<ProjectEditFormInput>;
}

type ProjectFormProps = ProjectCreateFormProps | ProjectEditFormProps;

export function ProjectForm(props: ProjectFormProps) {
  if (props.mode === "edit") return <ProjectEditForm {...props} />;
  return <ProjectCreateForm {...props} />;
}

function ProjectCreateForm({
  onSuccess,
  onCancel,
  defaultValues,
}: ProjectCreateFormProps) {
  const {
    register,
    handleSubmit,
    watch,
    setValue,
    formState: { errors, isSubmitting },
  } = useForm<ProjectCreateInput>({
    resolver: zodResolver(projectCreateSchema),
    defaultValues: {
      repoType: "filesystem",
      branch: "main",
      ...defaultValues,
    },
  });

  const repoType = watch("repoType") ?? "filesystem";
  const isGithub = repoType === "github_pat";

  const [hasGithubToken, setHasGithubToken] = useState<boolean | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const formId = useId();
  const nameErrorId = `${formId}-name-error`;
  const repoPathErrorId = `${formId}-repo-path-error`;
  const githubTokenErrorId = `${formId}-github-token-error`;
  const submitErrorId = `${formId}-submit-error`;

  useEffect(() => {
    let cancelled = false;
    fetch("/api/user/github-token")
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!cancelled) setHasGithubToken(!!data?.configured);
      })
      .catch(() => {
        if (!cancelled) setHasGithubToken(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  function failSubmit(message: string) {
    setSubmitError(message);
    toast.error(message);
  }

  async function onSubmit(data: ProjectCreateInput) {
    setSubmitError(null);
    try {
      const res = await fetch("/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
      });

      if (!res.ok) {
        const json = await res.json();
        failSubmit(json.error || "Failed to save project");
        return;
      }

      const project = await res.json();
      toast.success("Project created");
      onSuccess?.(project);
    } catch {
      failSubmit("Something went wrong");
    }
  }

  const githubNotReady = isGithub && hasGithubToken === false;

  return (
    <form onSubmit={handleSubmit(onSubmit)} className="space-y-4">
      <div className="space-y-2">
        <Label htmlFor="name">Project Name</Label>
        <Input
          id="name"
          {...register("name")}
          placeholder="My Project"
          aria-invalid={errors.name ? true : undefined}
          aria-describedby={errors.name ? nameErrorId : undefined}
        />
        {errors.name && (
          <p
            id={nameErrorId}
            role="alert"
            className="text-sm text-red-700 dark:text-destructive"
          >
            {errors.name.message}
          </p>
        )}
      </div>

      <div className="space-y-2">
        <Label>Repository Source</Label>
        <div className="flex gap-2">
          <Button
            type="button"
            size="sm"
            variant={!isGithub ? "default" : "outline"}
            aria-pressed={!isGithub}
            onClick={() => setValue("repoType", "filesystem")}
          >
            Filesystem
          </Button>
          <Button
            type="button"
            size="sm"
            variant={isGithub ? "default" : "outline"}
            aria-pressed={isGithub}
            onClick={() => setValue("repoType", "github_pat")}
          >
            GitHub
          </Button>
        </div>
        <input type="hidden" {...register("repoType")} />
        {isGithub && (
          <p className="text-xs text-muted-foreground">
            Requires a GitHub token in Settings.
          </p>
        )}
      </div>

      <div className="space-y-2">
        <Label htmlFor="repoPath">
          {isGithub ? "Repository URL" : "Repository Path"}
        </Label>
        <Input
          id="repoPath"
          {...register("repoPath")}
          placeholder={
            isGithub
              ? "https://github.com/owner/repo.git"
              : "/path/to/project"
          }
          aria-invalid={errors.repoPath ? true : undefined}
          aria-describedby={
            errors.repoPath
              ? repoPathErrorId
              : githubNotReady
                ? githubTokenErrorId
                : undefined
          }
        />
        {errors.repoPath && (
          <p
            id={repoPathErrorId}
            role="alert"
            className="text-sm text-red-700 dark:text-destructive"
          >
            {errors.repoPath.message}
          </p>
        )}
      </div>

      <div className="space-y-2">
        <Label htmlFor="branch">Branch</Label>
        <Input id="branch" {...register("branch")} placeholder="main" />
      </div>

      <div className="space-y-2">
        <Label htmlFor="description">Description (optional)</Label>
        <Input
          id="description"
          {...register("description")}
          placeholder="Brief description"
        />
      </div>

      {githubNotReady && (
        <p
          id={githubTokenErrorId}
          role="alert"
          className="text-sm text-red-700 dark:text-destructive"
        >
          No GitHub token configured. Add one in Settings → GitHub Integration
          before creating a GitHub-backed project.
        </p>
      )}

      <FormAlert id={submitErrorId}>{submitError}</FormAlert>

      <div className="flex justify-end gap-2">
        {onCancel && (
          <Button type="button" variant="outline" onClick={onCancel}>
            Cancel
          </Button>
        )}
        <Button type="submit" disabled={isSubmitting || githubNotReady}>
          {isSubmitting ? "Saving..." : "Create Project"}
        </Button>
      </div>
    </form>
  );
}

function ProjectEditForm({
  onSuccess,
  onCancel,
  defaultValues,
  projectId,
}: ProjectEditFormProps) {
  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<ProjectEditFormInput>({
    resolver: zodResolver(projectEditFormSchema),
    defaultValues: {
      name: defaultValues?.name ?? "",
      branch: defaultValues?.branch ?? "main",
      description: defaultValues?.description ?? "",
    },
  });

  const [submitError, setSubmitError] = useState<string | null>(null);

  const formId = useId();
  const nameErrorId = `${formId}-name-error`;
  const branchErrorId = `${formId}-branch-error`;
  const descriptionErrorId = `${formId}-description-error`;
  const submitErrorId = `${formId}-submit-error`;

  function failSubmit(message: string) {
    setSubmitError(message);
    toast.error(message);
  }

  async function onSubmit(data: ProjectEditFormInput) {
    setSubmitError(null);
    try {
      // The API refuses any key outside its allowlist, so the body names the
      // three fields this form edits.
      const res = await fetch(`/api/projects/${projectId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: data.name,
          branch: data.branch,
          description: data.description,
        }),
      });

      if (!res.ok) {
        const json = await res.json();
        failSubmit(json.error || "Failed to save project");
        return;
      }

      const project = await res.json();
      toast.success("Project updated");
      onSuccess?.(project);
    } catch {
      failSubmit("Something went wrong");
    }
  }

  return (
    <form onSubmit={handleSubmit(onSubmit)} className="space-y-4">
      <div className="space-y-2">
        <Label htmlFor="name">Project Name</Label>
        <Input
          id="name"
          {...register("name")}
          placeholder="My Project"
          aria-invalid={errors.name ? true : undefined}
          aria-describedby={errors.name ? nameErrorId : undefined}
        />
        {errors.name && (
          <p
            id={nameErrorId}
            role="alert"
            className="text-sm text-red-700 dark:text-destructive"
          >
            {errors.name.message}
          </p>
        )}
      </div>

      <div className="space-y-2">
        <Label htmlFor="branch">Branch</Label>
        <Input
          id="branch"
          {...register("branch")}
          placeholder="main"
          aria-invalid={errors.branch ? true : undefined}
          aria-describedby={errors.branch ? branchErrorId : undefined}
        />
        {errors.branch && (
          <p
            id={branchErrorId}
            role="alert"
            className="text-sm text-red-700 dark:text-destructive"
          >
            {errors.branch.message}
          </p>
        )}
      </div>

      <div className="space-y-2">
        <Label htmlFor="description">Description (optional)</Label>
        <Input
          id="description"
          {...register("description")}
          placeholder="Brief description"
          aria-invalid={errors.description ? true : undefined}
          aria-describedby={errors.description ? descriptionErrorId : undefined}
        />
        {errors.description && (
          <p
            id={descriptionErrorId}
            role="alert"
            className="text-sm text-red-700 dark:text-destructive"
          >
            {errors.description.message}
          </p>
        )}
      </div>

      <FormAlert id={submitErrorId}>{submitError}</FormAlert>

      <div className="flex justify-end gap-2">
        {onCancel && (
          <Button type="button" variant="outline" onClick={onCancel}>
            Cancel
          </Button>
        )}
        <Button type="submit" disabled={isSubmitting}>
          {isSubmitting ? "Saving..." : "Update"}
        </Button>
      </div>
    </form>
  );
}
