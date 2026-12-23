import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { SidebarProvider } from "@/components/redesign/chrome/sidebar-context";
import { Rail } from "@/components/redesign/chrome/rail";
import { SidebarPanel } from "@/components/redesign/chrome/sidebar-panel";
import { SourceLink } from "@/components/redesign/chrome/source-link";
import { MobileNav } from "@/components/layout/mobile-nav";
import { ActiveRunsProvider } from "@/components/active-runs/active-runs-context";
import { getSidebarProjects } from "@/lib/redesign/sidebar-projects";
import { getSourceCodeUrl } from "@/lib/source-url";

export default async function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const session = await auth();

  if (!session?.user) {
    redirect("/auth/login");
  }

  const projects = await getSidebarProjects(session.user.id);

  return (
    <ActiveRunsProvider>
      <SidebarProvider>
        <div className="stage-bg-v3 flex h-screen bg-background">
          <a
            href="#main"
            className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-4 focus:z-50 focus:rounded-[6px] focus:bg-background focus:px-3 focus:py-2 focus:text-sm focus:font-medium focus:text-foreground focus:shadow-lg focus:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
          >
            Skip to content
          </a>
          <Rail user={session.user} />
          <SidebarPanel user={session.user} projects={projects} />
          {/* Column so the AGPL source footer sits under main on every
              viewport; the sidebar is hidden below md. */}
          <div className="flex min-w-0 flex-1 flex-col">
            <MobileNav user={session.user} />
            {/* `relative` makes the scroll container the containing block of
                every unanchored absolute element inside it (an `sr-only`
                span, for example). Without it such an element takes the
                viewport as its containing block, main's overflow does not
                clip it, and it stretches the document below the shell. */}
            <main
              id="main"
              tabIndex={-1}
              className="relative min-h-0 flex-1 overflow-y-auto p-4 md:p-6"
            >
              {children}
            </main>
            <SourceLink href={getSourceCodeUrl()} />
          </div>
        </div>
      </SidebarProvider>
    </ActiveRunsProvider>
  );
}
