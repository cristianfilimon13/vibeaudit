import { emailShell, emailSubject, escapeHtml } from "@/lib/notifications/templates/shared";

export type AutoStartFailedReason =
  | "clone_failed"
  | "graph_failed"
  | "launch_failed"
  | "prompt_gen_failed";

export interface AutoStartFailedTemplateInput {
  projectName: string;
  projectUrl: string;
  retryUrl: string;
  reason: AutoStartFailedReason;
  errorMessage?: string | null;
}

const reasonLabels: Record<AutoStartFailedReason, string> = {
  clone_failed: "Repository clone failed",
  graph_failed: "Code graph indexing failed",
  launch_failed: "The next audit step could not start",
  prompt_gen_failed: "Prompt generation failed",
};

export function renderAutoStartFailedEmail(input: AutoStartFailedTemplateInput) {
  const subject = emailSubject(`${input.projectName} — audit couldn't start`);
  const safeProject = escapeHtml(input.projectName);
  const safeReason = escapeHtml(reasonLabels[input.reason]);
  const safeError = escapeHtml(
    input.errorMessage || "The project was created, but the automatic first audit could not start."
  );
  const safeProjectUrl = escapeHtml(input.projectUrl);
  const safeRetryUrl = escapeHtml(input.retryUrl);

  const html = emailShell(`
    <h1 style="margin:0 0 10px;font-size:22px;line-height:1.2;letter-spacing:-0.02em">${safeProject} couldn't start its first audit</h1>
    <p style="margin:0 0 14px;color:#5A5550;font-size:14px;line-height:1.6">${safeReason}. You can retry the audit from the project page.</p>
    <div style="border-left:4px solid #C0382B;background:rgba(192,56,43,.08);border-radius:6px;padding:12px;color:#3A3733;font:13px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace">${safeError}</div>
    <p style="margin:22px 0 0">
      <a href="${safeProjectUrl}" style="display:inline-block;border-radius:6px;background:#D08A1F;color:#0B0A09;padding:11px 14px;font-weight:600;text-decoration:none">Open project →</a>
    </p>
    <p style="margin:12px 0 0">
      <a href="${safeRetryUrl}" style="display:inline-block;border-radius:6px;border:1px solid #D08A1F;color:#D08A1F;padding:11px 14px;font-weight:600;text-decoration:none">Retry</a>
    </p>`);

  return {
    subject,
    html,
    text: [
      `${input.projectName} couldn't auto-start its first audit.`,
      `${reasonLabels[input.reason]}.`,
      input.errorMessage ? `\n${input.errorMessage}` : null,
      `\nOpen project: ${input.projectUrl}`,
      `Retry: ${input.retryUrl}`,
    ]
      .filter(Boolean)
      .join("\n"),
  };
}
