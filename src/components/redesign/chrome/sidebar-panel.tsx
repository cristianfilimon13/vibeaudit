"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ChevronLeft, Search, Settings } from "lucide-react";
import { SignOutButton } from "@/components/auth/sign-out-button";
import { ThemeToggle } from "@/components/layout/theme-toggle";
import { useSidebar } from "@/components/redesign/chrome/sidebar-context";
import { SidebarProjects } from "@/components/redesign/chrome/sidebar-projects";
import { SidebarSlotDomains } from "@/components/redesign/chrome/sidebar-slot-domains";
import { SidebarSlotFindings } from "@/components/redesign/chrome/sidebar-slot-findings";
import { SidebarSlotAudits } from "@/components/redesign/chrome/sidebar-slot-audits";
import type { SidebarProject } from "@/lib/redesign/sidebar-types";
import { cn } from "@/lib/utils";

interface SidebarPanelProps {
  projects: SidebarProject[];
  user: {
    name?: string | null;
    email?: string | null;
  };
}

export function SidebarPanel({ projects, user }: SidebarPanelProps) {
  const { open, setOpen, context } = useSidebar();
  const router = useRouter();
  const [query, setQuery] = useState("");

  function onSearchKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter") {
      const search = query.trim();
      if (!search) return;
      event.preventDefault();
      router.push("/projects?search=" + encodeURIComponent(search));
    } else if (event.key === "Escape") {
      event.preventDefault();
      setQuery("");
    }
  }

  return (
    <aside
      aria-label="Project context"
      className={cn(
        "hidden h-screen shrink-0 overflow-hidden border-r border-ink-800 bg-ink-1000 text-ink-100 transition-[width] duration-[240ms] ease-[cubic-bezier(.2,.7,.3,1)] md:block",
        open ? "w-[240px]" : "w-0"
      )}
      // Collapsed, the panel keeps its content mounted for the width
      // transition: `inert` takes its links, buttons and search input out of
      // the tab order, and `aria-hidden` out of the accessibility tree.
      aria-hidden={!open}
      inert={!open}
    >
      <div className="flex h-full w-[240px] flex-col bg-ink-1000">
        <div className="border-b border-ink-800 p-3">
          <div className="flex h-8 items-center justify-between">
            <Link href="/dashboard" className="text-sm font-semibold tracking-tight">
              VibeAudit
            </Link>
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="flex h-7 w-7 items-center justify-center rounded-[6px] text-ink-400 hover:bg-ink-900 hover:text-ink-0"
              aria-label="Collapse sidebar"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
          </div>
          <label className="relative mt-3 block">
            <Search className="absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ink-500" />
            <input
              id="redesign-sidebar-search"
              aria-label="Search projects"
              placeholder="Search  ⌘K"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={onSearchKeyDown}
              className="h-8 w-full rounded-[7px] border border-ink-800 bg-ink-900 px-8 font-mono text-xs text-ink-100 outline-none transition-[color,box-shadow] placeholder:text-ink-500 focus-visible:ring-[3px] focus-visible:ring-ring/50"
            />
          </label>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-3">
          <SectionLabel>Projects</SectionLabel>
          <SidebarProjects projects={projects} query={query} />

          {context.kind !== null && (
            <div className="mt-5">
              <SectionLabel>
                {context.kind === "domains" && "Domains"}
                {context.kind === "findings" && "Findings"}
                {context.kind === "audits" && "Audit runs"}
              </SectionLabel>
              {context.kind === "domains" && (
                <SidebarSlotDomains
                  items={context.items}
                  activeDomainId={context.activeDomainId}
                />
              )}
              {context.kind === "findings" && (
                <SidebarSlotFindings
                  items={context.items}
                  activeFindingId={context.activeFindingId}
                  onSelect={context.onSelectFinding}
                />
              )}
              {context.kind === "audits" && (
                <SidebarSlotAudits
                  items={context.items}
                  currentRunId={context.currentRunId}
                />
              )}
            </div>
          )}
        </div>

        <div className="border-t border-ink-800 p-3">
          <ThemeToggle />
          <div className="mt-3 flex items-center gap-2 rounded-[8px] bg-ink-900 p-2">
            <div className="flex h-8 w-8 items-center justify-center rounded-full bg-amber-500 font-mono text-[11px] font-semibold text-ink-1000">
              {(user.name || user.email || "?").slice(0, 2).toUpperCase()}
            </div>
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm font-medium">{user.name || "User"}</div>
              <div className="truncate text-[11px] text-ink-300">{user.email}</div>
            </div>
            <Link
              href="/settings"
              aria-label="Settings"
              className="flex h-7 w-7 items-center justify-center rounded-[6px] text-ink-400 hover:bg-ink-800 hover:text-ink-0"
            >
              <Settings className="h-4 w-4" />
            </Link>
          </div>
          <SignOutButton className="mt-2 w-full justify-start text-ink-300 hover:text-ink-0" />
        </div>
      </div>
    </aside>
  );
}

function SectionLabel({ children }: { children: React.ReactNode }) {
  return (
    <div className="mb-2 font-mono text-[10px] font-medium uppercase tracking-[0.08em] text-ink-500">
      {children}
    </div>
  );
}
