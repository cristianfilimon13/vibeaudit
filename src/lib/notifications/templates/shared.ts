import { amber, gradeColors, ink } from "@/lib/redesign/tokens";
import { validateEnv } from "@/lib/env";

export function escapeHtml(value: string | null | undefined) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function emailSubject(subject: string): string {
  return Array.from(subject, (character) => {
    const code = character.charCodeAt(0);
    return code <= 31 || code === 127 ? " " : character;
  })
    .join("")
    .replace(/ {2,}/g, " ");
}

export function gradePillHtml(grade: string | null | undefined) {
  const key = (grade?.[0]?.toUpperCase() ?? "F") as keyof typeof gradeColors;
  const background = gradeColors[key] ?? gradeColors.F;
  const color = key === "A" || key === "B" ? ink[0] : ink[1000];

  return `<span style="display:inline-block;min-width:44px;border-radius:10px;background:${background};color:${color};font:600 24px/44px ui-monospace,SFMono-Regular,Menlo,monospace;text-align:center">${escapeHtml(key)}</span>`;
}

export function emailShell(content: string) {
  return `<!doctype html>
<html>
  <body style="margin:0;background:${ink[50]};color:${ink[1000]};font-family:Geist,Arial,sans-serif">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:${ink[50]};padding:28px 12px">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:${ink[0]};border:1px solid ${ink[200]};border-radius:12px;overflow:hidden">
            <tr>
              <td style="padding:22px 24px;border-bottom:1px solid ${ink[200]}">
                <strong style="font-size:18px;letter-spacing:-0.01em">VibeAudit</strong>
                <span style="display:inline-block;margin-left:8px;color:${amber[600]};font:500 12px ui-monospace,SFMono-Regular,Menlo,monospace">check-up</span>
              </td>
            </tr>
            <tr><td style="padding:24px">${content}</td></tr>
            <tr>
              <td style="padding:18px 24px;border-top:1px solid ${ink[200]};color:${ink[500]};font-size:12px;line-height:1.5">
                Notification settings live in <a href="${escapeHtml(validateEnv().NEXT_PUBLIC_APP_URL)}/settings#notifications" style="color:${amber[600]}">Account settings</a>.
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;
}
