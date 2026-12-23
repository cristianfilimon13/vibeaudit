import { DOMAIN_META } from "@/lib/domain-labels";

export function sanitizeFilename(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/-+$/, "");
}

export function buildFilename(projectName: string, domain: string, date: string): string {
  const domainLabel = DOMAIN_META[domain]?.short?.toLowerCase() ?? domain.toLowerCase();
  return `${sanitizeFilename(projectName)}_${domainLabel}_${date}.md`;
}

export function buildZipFilename(
  projectName: string,
  date: string,
  runNumber?: number | null,
  severities?: readonly string[],
): string {
  const base = sanitizeFilename(projectName);
  const run = runNumber != null ? `_run-${runNumber}` : "";
  // A filtered export names its severities, so the file says it is partial.
  const filter = severities?.length
    ? `_${severities.map((severity) => severity.toLowerCase()).join("-")}`
    : "";
  return `${base}_audit${run}_${date}${filter}.zip`;
}

export function copyToClipboard(text: string): Promise<void> {
  return navigator.clipboard.writeText(text);
}

function filenameFromContentDisposition(header: string | null): string | null {
  if (!header) return null;
  const match = /filename="?([^"]+)"?/.exec(header);
  return match?.[1]?.trim() || null;
}

// A non-OK export response. `status` lets a caller tell "nothing to export"
// (404) apart from a server error.
export class EndpointDownloadError extends Error {
  constructor(readonly status: number) {
    super(`Download failed (${status})`);
    this.name = "EndpointDownloadError";
  }
}

/**
 * Fetches an export endpoint and triggers a browser download from the blob,
 * using the server-provided `Content-Disposition` filename. Unlike a raw
 * `window.location` navigation, a non-OK response throws instead of navigating
 * the user to the JSON error body — callers surface it (e.g. a toast).
 */
export async function triggerEndpointDownload(
  url: string,
  fallbackFilename = "audit-report",
): Promise<void> {
  const res = await fetch(url);
  if (!res.ok) {
    throw new EndpointDownloadError(res.status);
  }
  const blob = await res.blob();
  const filename =
    filenameFromContentDisposition(res.headers.get("Content-Disposition")) ??
    fallbackFilename;
  const objectUrl = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = objectUrl;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(objectUrl);
}
