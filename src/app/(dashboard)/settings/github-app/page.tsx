import type { Metadata } from "next";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";

import { GithubAppResult } from "@/components/settings/github-app-result";
import { auth } from "@/lib/auth";
import { sessionCookieNames } from "@/lib/auth/cookie-names";
import {
  completeManifestFlow,
  getInstanceUrl,
} from "@/lib/github/app-manifest";

export const metadata: Metadata = { title: "GitHub App" };

type SearchParams = { code?: string | string[]; state?: string | string[] };

function single(value: string | string[] | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

// GitHub's redirect_url for the manifest flow (src/lib/github/app-manifest.ts).
// The page converts the one-time code and shows the App's keys once; nothing is
// stored. A reload converts the same code again, which GitHub refuses.
export default async function GithubAppResultPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const session = await auth();
  if (!session?.user) redirect("/auth/login");
  if (!session.user.isSuperAdmin) {
    return <GithubAppResult outcome={{ ok: false, reason: "FORBIDDEN" }} />;
  }

  const params = await searchParams;
  // The same name the manifest route sets: `__Host-` on https.
  const stateCookie = sessionCookieNames(getInstanceUrl()).manifestState;
  const outcome = await completeManifestFlow({
    code: single(params.code),
    state: single(params.state),
    expectedState: (await cookies()).get(stateCookie)?.value,
  });

  return <GithubAppResult outcome={outcome} />;
}
