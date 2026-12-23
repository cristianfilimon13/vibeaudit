"use client";

import { useEffect, useState, useCallback } from "react";
import { useRouter } from "next/navigation";
import { useSession } from "next-auth/react";
import Link from "next/link";
import { ArrowLeft } from "lucide-react";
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
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { ProjectForm } from "@/components/projects/project-form";
import { ApiBudgetCard } from "@/components/projects/api-budget-card";
import { ByokProjectCard } from "@/components/projects/byok-project-card";
import { ChangeSourceModal } from "@/components/redesign/projects/settings/change-source-modal";
import { useProjectRoute } from "@/components/routing/project-route-provider";
import { LoadingSkeleton } from "@/components/ui/loading-skeleton";

interface ProjectSettings {
  id: string;
  name: string;
  repoPath: string;
  repoType: string;
  installationId: string | null;
  githubRepoId: string | null;
  branch: string;
  description: string | null;
  useByok: boolean;
  /** GITHUB_APP_SLUG from GET /api/projects/[id]: empty or `null` while the App is off. */
  githubAppSlug: string | null;
}

export default function ProjectSettingsPage() {
  const { projectId, projectSlug } = useProjectRoute();
  const router = useRouter();
  const { data: session } = useSession();
  const [project, setProject] = useState<ProjectSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [deleting, setDeleting] = useState(false);

  const fetchProject = useCallback(async () => {
    try {
      const res = await fetch(`/api/projects/${projectId}`);
      if (!res.ok) {
        router.push("/projects");
        return;
      }
      setProject(await res.json());
    } finally {
      setLoading(false);
    }
  }, [projectId, router]);

  useEffect(() => {
    fetchProject();
  }, [fetchProject]);

  async function handleDelete() {
    setDeleting(true);
    try {
      const res = await fetch(`/api/projects/${projectId}`, {
        method: "DELETE",
      });
      if (!res.ok) {
        toast.error("Failed to delete project");
        return;
      }
      toast.success("Project deleted");
      router.push("/projects");
    } catch {
      toast.error("Something went wrong");
    } finally {
      setDeleting(false);
    }
  }

  if (loading) {
    return (
      <LoadingSkeleton
        label="Loading project settings"
        className="h-64 animate-pulse rounded-lg bg-muted"
      />
    );
  }

  if (!project) return null;

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <Button variant="ghost" size="icon" asChild>
          <Link href={`/projects/${projectSlug}`} aria-label="Back to project">
            <ArrowLeft className="h-4 w-4" />
          </Link>
        </Button>
        <h1 className="text-3xl font-bold">Project Settings</h1>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Edit Project</CardTitle>
          <CardDescription>Update your project details</CardDescription>
        </CardHeader>
        <CardContent>
          <ProjectForm
            mode="edit"
            projectId={projectId}
            defaultValues={{
              name: project.name,
              branch: project.branch,
              description: project.description || undefined,
            }}
            onSuccess={(updated) => {
              toast.success("Project updated");
              // A rename recomputes the slug server-side, so navigate to the
              // updated slug from the response (the context slug is now stale).
              router.push(`/projects/${updated.slug ?? projectSlug}`);
              router.refresh();
            }}
          />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Source</CardTitle>
          <CardDescription>
            Keep this pointed at the same repository when swapping connection
            methods.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <p className="text-sm font-medium">{project.repoPath}</p>
            <p className="mt-1 font-mono text-[11px] uppercase tracking-[0.06em] text-muted-foreground">
              {project.repoType}
            </p>
          </div>
          <ChangeSourceModal
            project={project}
            githubAppSlug={project.githubAppSlug || null}
            onUpdated={fetchProject}
          />
        </CardContent>
      </Card>

      <ApiBudgetCard
        projectId={projectId}
        isSuperAdmin={session?.user.isSuperAdmin}
      />

      <ByokProjectCard
        projectId={projectId}
        initialUseByok={project.useByok}
      />

      <Card className="border-destructive/50">
        <CardHeader>
          <CardTitle className="text-destructive">Danger Zone</CardTitle>
          <CardDescription>
            This action cannot be undone.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <AlertDialog>
            <AlertDialogTrigger asChild>
              <Button variant="destructive" disabled={deleting}>
                {deleting ? "Deleting..." : "Delete Project"}
              </Button>
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Delete project?</AlertDialogTitle>
                <AlertDialogDescription>
                  This will delete &quot;{project.name}&quot; and all its audit
                  runs. This action cannot be undone.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Cancel</AlertDialogCancel>
                <AlertDialogAction onClick={handleDelete}>
                  Delete
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </CardContent>
      </Card>
    </div>
  );
}
