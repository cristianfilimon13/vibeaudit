import type { Metadata } from "next";
import { auth } from "@/lib/auth";
import { redirect } from "next/navigation";
import Link from "next/link";
import { SignOutButton } from "@/components/auth/sign-out-button";
import { BreadcrumbCrumb } from "@/components/redesign";
import { AccountTabs } from "@/components/redesign/account/account-tabs";
import {
  GITHUB_CALLBACK_CODES,
  type GithubCallbackCode,
} from "@/components/settings/github-integration/types";
import { isGithubAppEnabled, validateEnv } from "@/lib/env";
import { getEngineSettings } from "@/lib/audit/engine-settings";
import { getEmailSetup } from "@/lib/notifications/email-config";

export const metadata: Metadata = { title: "Settings" };

type SearchParams = { github?: string | string[] };

// The GitHub install callback refuses by sending the user here with
// `?github=<code>`. Only a known code becomes the GitHub card's notice: any
// other value is ignored, so the URL cannot put free text on the page.
function githubNoticeFrom(value: string | string[] | undefined): GithubCallbackCode | null {
  return GITHUB_CALLBACK_CODES.find((code) => code === value) ?? null;
}

function getInitials(name: string | null | undefined, email: string | null | undefined): string {
  const source = (name && name.trim()) || (email && email.split("@")[0]) || "?";
  const parts = source.split(/[\s._-]+/).filter(Boolean);
  if (parts.length >= 2) {
    return (parts[0]![0]! + parts[1]![0]!).toUpperCase();
  }
  return source.slice(0, 2).toUpperCase();
}

export default async function SettingsPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const session = await auth();
  if (!session?.user) redirect("/auth/login");
  const githubNotice = githubNoticeFrom((await searchParams).github);

  const name = session.user.name || "Your account";
  const email = session.user.email || "";
  const initials = getInitials(session.user.name, session.user.email);
  // GitHub sign-in and the App card both follow the slug. An env file can
  // carry a blank GITHUB_APP_SLUG while the App is off: `null` is that state.
  const githubAppSlug = isGithubAppEnabled()
    ? (validateEnv().GITHUB_APP_SLUG ?? null)
    : null;
  const isSuperAdmin = session.user.isSuperAdmin === true;
  // The manifest setup creates an App for the whole instance: super-admin only,
  // and only while the instance has none.
  const canCreateGithubApp = isSuperAdmin && !isGithubAppEnabled();
  // The super-admin turns email on from the setup card (a key saved in
  // Settings, else the env file). Every user's Notifications note follows the
  // result. Only the super-admin gets the setup, with the key masked; nobody
  // gets the key.
  const [emailSetup, engineSettings] = await Promise.all([
    getEmailSetup(),
    isSuperAdmin ? getEngineSettings() : null,
  ]);

  return (
    <div className="space-y-5">
      {/* Hero */}
      <div className="border-b border-border pb-5">
        <div className="mb-2 flex items-center gap-2">
          <Link href="/dashboard">
            <BreadcrumbCrumb>Dashboard</BreadcrumbCrumb>
          </Link>
          <span className="text-muted-foreground/50">/</span>
          <BreadcrumbCrumb variant="active">My account</BreadcrumbCrumb>
        </div>
        <div className="flex flex-col items-start justify-between gap-5 md:flex-row md:items-center">
          <div className="flex items-center gap-4">
            <span className="flex h-16 w-16 shrink-0 items-center justify-center rounded-full bg-amber-500 text-2xl font-semibold tracking-tight-2 text-ink-1000">
              {initials}
            </span>
            <div className="flex flex-col gap-1.5">
              <h1 className="text-[30px] font-semibold leading-none tracking-tight-3 text-ink-1000 dark:text-ink-50">
                {name}
              </h1>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px]">
                <span className="font-mono text-[12px] text-muted-foreground">
                  {email}
                </span>
              </div>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <SignOutButton variant="outline" />
          </div>
        </div>
      </div>

      <AccountTabs
        githubAppSlug={githubAppSlug}
        canCreateGithubApp={canCreateGithubApp}
        emailConfigured={emailSetup.source !== null}
        engineSettings={engineSettings}
        emailSetup={isSuperAdmin ? emailSetup : null}
        githubNotice={githubNotice}
      />
    </div>
  );
}
