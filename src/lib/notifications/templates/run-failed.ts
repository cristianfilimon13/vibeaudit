import { emailShell, emailSubject, escapeHtml } from "@/lib/notifications/templates/shared";

export interface RunFailedTemplateInput {
  projectName: string;
  runNumber: number;
  errorMessage?: string | null;
  dashboardUrl: string;
}

export function renderRunFailedEmail(input: RunFailedTemplateInput) {
  const subject = emailSubject(`${input.projectName} — audit run #${input.runNumber} failed`);
  const safeProject = escapeHtml(input.projectName);
  const safeError = escapeHtml(input.errorMessage || "The worker stopped before it could finish this audit run.");
  const safeUrl = escapeHtml(input.dashboardUrl);

  const html = emailShell(`
    <h1 style="margin:0 0 10px;font-size:22px;line-height:1.2;letter-spacing:-0.02em">${safeProject} audit run failed</h1>
    <p style="margin:0 0 14px;color:#5A5550;font-size:14px;line-height:1.6">Run #${input.runNumber} did not finish. The project is safe; this just needs another check-up.</p>
    <div style="border-left:4px solid #C0382B;background:rgba(192,56,43,.08);border-radius:6px;padding:12px;color:#3A3733;font:13px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace">${safeError}</div>
    <p style="margin:22px 0 0"><a href="${safeUrl}" style="display:inline-block;border-radius:6px;background:#D08A1F;color:#0B0A09;padding:11px 14px;font-weight:600;text-decoration:none">Open audit run</a></p>`);

  return {
    subject,
    html,
    text: `${input.projectName} audit run #${input.runNumber} failed. ${input.errorMessage ?? ""} Open it: ${input.dashboardUrl}`,
  };
}
