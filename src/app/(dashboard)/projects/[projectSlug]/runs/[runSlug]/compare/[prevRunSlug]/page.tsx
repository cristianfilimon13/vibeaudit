import { permanentRedirect } from "next/navigation";

export default async function LegacyCompareRedirect({
  params,
}: {
  params: Promise<{ projectSlug: string; runSlug: string; prevRunSlug: string }>;
}) {
  // The run report is now adaptive (comparative when the run links a previous
  // run), so legacy per-run compare bookmarks land on the unified report.
  const { projectSlug, runSlug } = await params;
  permanentRedirect(`/projects/${projectSlug}/runs/${runSlug}`);
}
