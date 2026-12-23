import { log } from "@/lib/logger";
import { sendEmail } from "@/lib/notifications/email";
import { getEffectivePrefs } from "@/lib/notifications/prefs";
import {
  renderAutoStartFailedEmail,
  type AutoStartFailedReason,
} from "@/lib/notifications/templates/auto-start-failed";
import { prisma } from "@/lib/prisma";
import { validateEnv } from "@/lib/env";

export interface SendAutoStartFailedEmailInput {
  userId: string;
  projectId: string;
  projectName: string;
  reason: AutoStartFailedReason;
  errorMessage?: string | null;
}

export async function sendAutoStartFailedEmail(
  input: SendAutoStartFailedEmailInput
) {
  const [user, project] = await Promise.all([
    prisma.user.findUnique({
      where: { id: input.userId },
      select: {
        email: true,
        notificationPrefs: true,
      },
    }),
    // Workers only carry the project id; load the slug for the URL.
    prisma.project.findUnique({
      where: { id: input.projectId },
      select: { slug: true },
    }),
  ]);
  if (!user?.email) return { skipped: true as const, reason: "missing-email" };

  const prefs = getEffectivePrefs(user);
  if (!prefs.emailOnRunFailed) {
    return { skipped: true as const, reason: "prefs-disabled" };
  }

  const appUrl = validateEnv().NEXT_PUBLIC_APP_URL;
  const projectUrl = `${appUrl}/projects/${project?.slug ?? input.projectId}`;
  const retryUrl = `${projectUrl}?retry=auto-start`;
  const email = renderAutoStartFailedEmail({
    projectName: input.projectName,
    projectUrl,
    retryUrl,
    reason: input.reason,
    errorMessage: input.errorMessage,
  });

  try {
    const result = await sendEmail({ to: user.email, ...email });
    log.info("[Notifications] Auto-start failed email handled", {
      userId: input.userId,
      projectId: input.projectId,
      reason: input.reason,
      skipped: result.skipped,
    });
    return result;
  } catch (error) {
    log.error("[Notifications] Auto-start failed email send failed", {
      userId: input.userId,
      projectId: input.projectId,
      reason: input.reason,
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}
