"use client";

import { useEffect, useRef, useSyncExternalStore } from "react";
import { Bell, FolderGit2, Settings } from "lucide-react";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ConnectedAccountsCard } from "@/components/settings/connected-accounts-card";
import { GithubAppSetupCard } from "@/components/settings/github-app-setup-card";
import { GithubIntegrationCard } from "@/components/settings/github-integration-card";
import { AnthropicKeyCard } from "@/components/settings/anthropic-key-card";
import { NotificationPrefsCard } from "@/components/settings/notification-prefs-card";
import { AuditEngineCard } from "@/components/settings/audit-engine-card";
import type { EngineSettings } from "@/lib/audit/engine-settings";
import { EmailSetupCard } from "@/components/settings/email-setup-card";
import type { GithubCallbackCode } from "@/components/settings/github-integration/types";
import type { EmailSetup } from "@/lib/notifications/email-setup";

// The tab id is the URL hash. Two ids are a contract: the GitHub install sends
// the current location as `state` and comes back to `#integrations`, and every
// email already sent links to `/settings#notifications`.
const TABS = [
  { id: "account", label: "Account", icon: Settings },
  { id: "integrations", label: "Integrations", icon: FolderGit2 },
  { id: "notifications", label: "Notifications", icon: Bell },
] as const;

type TabId = (typeof TABS)[number]["id"];

export function accountTabFromHash(hash: string): TabId {
  const normalized = hash.replace("#", "");
  return TABS.some((tab) => tab.id === normalized) ? (normalized as TabId) : "account";
}

export function replaceAccountTabHash(value: string) {
  if (!TABS.some((tab) => tab.id === value)) return;
  if (typeof window !== "undefined") {
    const nextUrl = new URL(window.location.href);
    nextUrl.hash = value;
    window.history.replaceState(null, "", nextUrl);
    // replaceState does not emit hashchange.
    window.dispatchEvent(new Event("account-tab-change"));
  }
}

function subscribeToTab(notify: () => void) {
  window.addEventListener("account-tab-change", notify);
  window.addEventListener("hashchange", notify);
  return () => {
    window.removeEventListener("account-tab-change", notify);
    window.removeEventListener("hashchange", notify);
  };
}

interface AccountTabsProps {
  githubAppSlug?: string | null;
  canCreateGithubApp?: boolean;
  emailConfigured: boolean;
  /** Only super-admins receive instance settings. */
  engineSettings?: EngineSettings | null;
  emailSetup?: EmailSetup | null;
  /** The refusal code the GitHub install callback put in the URL, if any. */
  githubNotice?: GithubCallbackCode | null;
}

export function AccountTabs({
  githubAppSlug,
  canCreateGithubApp = false,
  emailConfigured,
  emailSetup = null,
  engineSettings = null,
  githubNotice = null,
}: AccountTabsProps) {
  // The server never sees a URL fragment. Hydrate its Account tab first,
  // then follow the browser's actual hash, including a direct #integrations link.
  const activeTab = useSyncExternalStore(
    subscribeToTab,
    () => accountTabFromHash(window.location.hash),
    () => "account" as const
  );
  // Set by the Notifications note. The email card stays mounted, so it takes
  // the focus after the commit that shows the Integrations panel: an element
  // inside a `hidden` panel cannot take the focus.
  const focusEmailSetupRef = useRef(false);
  const emailSetupCardRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (activeTab !== "integrations" || !focusEmailSetupRef.current) return;
    focusEmailSetupRef.current = false;
    emailSetupCardRef.current?.focus();
  }, [activeTab]);

  function openEmailSetup() {
    focusEmailSetupRef.current = true;
    replaceAccountTabHash("integrations");
  }

  return (
    <Tabs value={activeTab} onValueChange={replaceAccountTabHash} className="space-y-5">
      {/* The list wraps on a phone. The base list has a fixed horizontal height
          (`h-9` under the same group variant); `h-auto` there lets the second
          row push the panel down instead of covering it. */}
      <TabsList
        variant="line"
        className="flex h-auto w-full flex-wrap justify-start gap-1 border-b border-border bg-ink-50/60 px-1 py-0 group-data-[orientation=horizontal]/tabs:h-auto dark:bg-ink-1000/40"
      >
        {TABS.map((tab) => {
          const Icon = tab.icon;
          return (
            <TabsTrigger
              key={tab.id}
              value={tab.id}
              className="-mb-px h-auto flex-none rounded-none border-0 border-b-2 border-transparent bg-transparent px-3.5 py-3 text-[13px] data-[state=active]:border-amber-500 data-[state=active]:bg-transparent data-[state=active]:font-semibold data-[state=active]:text-ink-1000 data-[state=active]:shadow-none dark:data-[state=active]:text-ink-50 [&::after]:hidden [&_svg]:h-3.5 [&_svg]:w-3.5 data-[state=active]:[&_svg]:text-amber-600 dark:data-[state=active]:[&_svg]:text-amber-400"
            >
              <Icon />
              {tab.label}
            </TabsTrigger>
          );
        })}
      </TabsList>

      <TabsContent value="account">
        <ConnectedAccountsCard githubEnabled={Boolean(githubAppSlug)} />
      </TabsContent>
      {/* The email card stays mounted across tab switches, so a request in
          flight keeps its guard: a Remove clicked after a switch back cannot
          land before a slow Save. The other cards load their data when they
          mount, so they still mount only while Integrations is open. */}
      <TabsContent
        value="integrations"
        forceMount
        hidden={activeTab !== "integrations"}
      >
        <div className="flex flex-col gap-5">
          {activeTab === "integrations" && (
            <>
              {canCreateGithubApp && <GithubAppSetupCard />}
              <GithubIntegrationCard
                githubAppSlug={githubAppSlug}
                githubNotice={githubNotice}
              />
              <AnthropicKeyCard />
            </>
          )}
          {engineSettings && <AuditEngineCard setup={engineSettings} />}
          {emailSetup && <EmailSetupCard ref={emailSetupCardRef} setup={emailSetup} />}
        </div>
      </TabsContent>
      {/* The card stays mounted across tab switches, so a PATCH in flight keeps
          its guard and its confirmed state. Radix does not hide a force-mounted
          panel: `hidden` takes the inactive panel out of the layout, the focus
          order and the accessibility tree. */}
      <TabsContent
        value="notifications"
        forceMount
        hidden={activeTab !== "notifications"}
      >
        <NotificationPrefsCard
          emailConfigured={emailConfigured}
          onOpenEmailSetup={emailSetup ? openEmailSetup : undefined}
        />
      </TabsContent>
    </Tabs>
  );
}
