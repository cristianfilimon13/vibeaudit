import type { Metadata } from "next";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { isGithubAppEnabled, validateEnv } from "@/lib/env";
import { getAuditBackendStatus } from "@/lib/audit/backend";
import type { FilesystemSource } from "@/components/redesign/projects/new/source-picker";
import { NewProjectClient } from "./new-project-client";

export const metadata: Metadata = { title: "New project" };

/**
 * The Filesystem card follows the checks that POST /api/projects runs
 * (assertFilesystemRepoAllowed): ALLOW_FILESYSTEM_PROJECTS, then a non-blank
 * FS_PROJECT_ROOT. When the card is off, `reason` names the check that stops it.
 */
function filesystemSource(): FilesystemSource {
  const env = validateEnv();
  if (!env.ALLOW_FILESYSTEM_PROJECTS) return { enabled: false, reason: "disabled" };
  const root = env.FS_PROJECT_ROOT?.trim();
  if (!root) return { enabled: false, reason: "no_root" };
  return { enabled: true, root };
}

export default async function NewProjectPage() {
  const session = await auth();
  const filesystem = filesystemSource();
  // The App is on only with all six GITHUB_APP_* set. An env file can still
  // carry GITHUB_APP_SLUG="" while the App is off, so the slug reaches the
  // client only when the App is on: `null` is the App-off state.
  const githubAppSlug = isGithubAppEnabled()
    ? (validateEnv().GITHUB_APP_SLUG ?? null)
    : null;
  // The manifest setup creates an App for the whole instance: super-admin only,
  // and only while the instance has none.
  const canCreateGithubApp =
    session?.user?.isSuperAdmin === true && !isGithubAppEnabled();
  // Only a super-admin picks the engine of a run (POST /api/projects ignores it
  // for anyone else). The picker starts on the deployment's configured engine.
  const engineChoice =
    session?.user?.isSuperAdmin === true
      ? { defaultEngine: (await getAuditBackendStatus()).engine }
      : null;
  let hasGithubApp = false;

  if (session?.user?.id) {
    hasGithubApp =
      (await prisma.githubInstallation.count({
        where: { userId: session.user.id, deletedAt: null },
      })) > 0;
  }

  return (
    <NewProjectClient
      filesystem={filesystem}
      hasGithubApp={hasGithubApp}
      githubAppSlug={githubAppSlug}
      canCreateGithubApp={canCreateGithubApp}
      engineChoice={engineChoice}
      autoStartEnabled={validateEnv().AUDIT_AUTO_START_ENABLED}
    />
  );
}
