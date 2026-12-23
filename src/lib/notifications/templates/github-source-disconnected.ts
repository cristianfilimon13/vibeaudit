import { emailShell, emailSubject, escapeHtml } from "@/lib/notifications/templates/shared";

export interface GithubSourceDisconnectedTemplateInput {
  accountLogin?: string | null;
  projectNames: string[];
  settingsUrl: string;
}

function renderProjectList(projectNames: string[]) {
  return projectNames
    .map(
      (name) =>
        `<li style="margin:0 0 6px;color:#3A3733">${escapeHtml(name)}</li>`
    )
    .join("");
}

export function renderGithubSourceDisconnectedEmail(
  input: GithubSourceDisconnectedTemplateInput
) {
  const projectCount = input.projectNames.length;
  const plural = projectCount === 1 ? "project" : "projects";
  const account = input.accountLogin ? ` @${input.accountLogin}` : "";
  const subject = emailSubject(
    projectCount === 1
      ? `${input.projectNames[0]} — GitHub App disconnected`
      : `${projectCount} projects — GitHub App disconnected`
  );
  const safeSettingsUrl = escapeHtml(input.settingsUrl);

  const html = emailShell(`
    <h1 style="margin:0 0 10px;font-size:22px;line-height:1.2;letter-spacing:-0.02em">GitHub access was removed${escapeHtml(account)}</h1>
    <p style="margin:0 0 14px;color:#5A5550;font-size:14px;line-height:1.6">VibeAudit can no longer read ${projectCount} ${plural}. Existing audit history stays available, but new audits need a connected source.</p>
    <ul style="margin:0 0 18px;padding:0 0 0 18px">${renderProjectList(input.projectNames)}</ul>
    <p style="margin:0 0 22px;color:#5A5550;font-size:14px;line-height:1.6">Reconnect the GitHub App or switch the project source when you are ready.</p>
    <p style="margin:0">
      <a href="${safeSettingsUrl}" style="display:inline-block;border-radius:6px;background:#D08A1F;color:#0B0A09;padding:11px 14px;font-weight:600;text-decoration:none">Open GitHub settings</a>
    </p>`);

  return {
    subject,
    html,
    text: [
      `GitHub access was removed${account}.`,
      `VibeAudit can no longer read ${projectCount} ${plural}.`,
      "",
      ...input.projectNames.map((name) => `- ${name}`),
      "",
      `Open GitHub settings: ${input.settingsUrl}`,
    ].join("\n"),
  };
}
