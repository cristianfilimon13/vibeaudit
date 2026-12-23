import { log } from "@/lib/logger";
import { sendEmail } from "@/lib/notifications/email";
import { getEffectivePrefs } from "@/lib/notifications/prefs";
import { renderGithubSourceDisconnectedEmail } from "@/lib/notifications/templates/github-source-disconnected";
import { prisma } from "@/lib/prisma";
import { validateEnv } from "@/lib/env";

export interface SourceDisconnectedProject {
  id: string;
  name: string;
}

export interface SendSourceDisconnectedEmailInput {
  userId: string;
  accountLogin?: string | null;
  projects: SourceDisconnectedProject[];
}

export async function sendSourceDisconnectedEmail(
  input: SendSourceDisconnectedEmailInput
) {
  if (input.projects.length === 0) {
    return { skipped: true as const, reason: "no-projects" };
  }

  const user = await prisma.user.findUnique({
    where: { id: input.userId },
    select: {
      email: true,
      notificationPrefs: true,
    },
  });
  if (!user?.email) return { skipped: true as const, reason: "missing-email" };

  const prefs = getEffectivePrefs(user);
  if (!prefs.emailOnSourceDisconnected) {
    log.info("[Notifications] Source disconnected email skipped by preference", {
      userId: input.userId,
      projectCount: input.projects.length,
    });
    return { skipped: true as const, reason: "prefs-disabled" };
  }

  const appUrl = validateEnv().NEXT_PUBLIC_APP_URL;
  const email = renderGithubSourceDisconnectedEmail({
    accountLogin: input.accountLogin,
    projectNames: input.projects.map((project) => project.name),
    settingsUrl: `${appUrl}/settings#integrations`,
  });

  try {
    const result = await sendEmail({ to: user.email, ...email });
    log.info("[Notifications] Source disconnected email handled", {
      userId: input.userId,
      projectCount: input.projects.length,
      skipped: result.skipped,
    });
    return result;
  } catch (error) {
    log.error("[Notifications] Source disconnected email send failed", {
      userId: input.userId,
      projectCount: input.projects.length,
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}
