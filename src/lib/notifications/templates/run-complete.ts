import { emailShell, emailSubject, escapeHtml, gradePillHtml } from "@/lib/notifications/templates/shared";

export interface RunCompleteTemplateInput {
  projectName: string;
  runNumber: number;
  grade: string | null;
  score: number | null;
  /** The coverage of a partial run. It takes the place of the grade and the score. */
  coverageMessage: string | null;
  dashboardUrl: string;
  refinementDisclaimer?: {
    kind: "partial" | "failed";
    reviewedCount?: number;
    totalCount?: number;
    helpUrl: string;
  };
}

export function renderRunCompleteEmail(input: RunCompleteTemplateInput) {
  const { coverageMessage } = input;
  const grade = input.grade ?? "N/A";
  const outcome = coverageMessage === null ? `grade ${grade}` : "partial audit";
  const subject = emailSubject(`${input.projectName} — audit run #${input.runNumber} done · ${outcome}`);
  const safeProject = escapeHtml(input.projectName);
  const safeUrl = escapeHtml(input.dashboardUrl);
  const disclaimer =
    input.refinementDisclaimer?.kind === "partial"
      ? `Note: quality review was partial for this run — ${input.refinementDisclaimer.reviewedCount ?? 0} of ${input.refinementDisclaimer.totalCount ?? 0} findings reviewed by our automated quality gate.`
      : input.refinementDisclaimer?.kind === "failed"
        ? "Note: quality review could not run for this audit. Findings are shown as produced by the audit engine."
        : null;
  const disclaimerHtml = disclaimer
    ? `<tr>
        <td colspan="2" style="padding-top:14px">
          <div style="border-radius:8px;border:1px solid #E5A23A40;background:#FDF5E6;padding:12px 14px;font-size:13px;line-height:1.6;color:#5A5550">
            ${escapeHtml(disclaimer)}
            <a href="${escapeHtml(input.refinementDisclaimer!.helpUrl)}" style="color:#A86915;text-decoration:underline">Learn more about quality review</a>
          </div>
        </td>
      </tr>`
    : "";
  const headingCells =
    coverageMessage === null && input.grade !== null
      ? `<td style="vertical-align:top">${gradePillHtml(input.grade)}</td>
        <td style="padding-left:16px;vertical-align:top">`
      : `<td colspan="2" style="vertical-align:top">`;
  const resultHtml =
    coverageMessage === null
      ? `finished with grade ${escapeHtml(grade)}${input.score === null ? "" : ` and score ${input.score}/100`}.`
      : `finished. ${escapeHtml(coverageMessage)}`;
  const resultText =
    coverageMessage ?? `Grade ${grade}${input.score === null ? "" : `, score ${input.score}/100`}.`;
  const html = emailShell(`
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
      <tr>
        ${headingCells}
          <h1 style="margin:0 0 8px;font-size:22px;line-height:1.2;letter-spacing:-0.02em">${safeProject} audit run is done</h1>
          <p style="margin:0;color:#5A5550;font-size:14px;line-height:1.6">Run #${input.runNumber} ${resultHtml}</p>
        </td>
      </tr>
      <tr>
        <td colspan="2" style="padding-top:22px">
          <a href="${safeUrl}" style="display:inline-block;border-radius:6px;background:#D08A1F;color:#0B0A09;padding:11px 14px;font-weight:600;text-decoration:none">Open audit run</a>
        </td>
      </tr>
      ${disclaimerHtml}
    </table>`);

  return {
    subject,
    html,
    text: `${input.projectName} audit run #${input.runNumber} is done. ${resultText}${disclaimer ? ` ${disclaimer} Learn more about quality review: ${input.refinementDisclaimer?.helpUrl}.` : ""} Open it: ${input.dashboardUrl}`,
  };
}
