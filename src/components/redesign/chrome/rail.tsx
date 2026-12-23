"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "@/lib/utils";
import { useSidebarChrome } from "@/components/redesign/chrome/sidebar-context";
import { LogoMark } from "@/components/redesign/chrome/logo-mark";
import { navItems } from "@/components/redesign/chrome/nav-items";
import { GlobalRunningIndicator } from "@/components/active-runs/global-running-indicator";

interface RailProps {
  user: {
    name?: string | null;
    email?: string | null;
  };
}

function initials(user: RailProps["user"]) {
  const source = user.name || user.email || "?";
  const parts = source.split(/\s+/).filter(Boolean);
  if (parts.length > 1) return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  return source.slice(0, 2).toUpperCase();
}

export function Rail({ user }: RailProps) {
  const pathname = usePathname();
  const { toggle, open } = useSidebarChrome();

  return (
    <aside
      aria-label="Primary navigation"
      className="hidden h-screen w-14 shrink-0 flex-col border-r border-ink-800 bg-ink-1000 text-ink-100 md:flex"
    >
      <button
        type="button"
        onClick={toggle}
        aria-expanded={open}
        className="flex h-14 w-14 items-center justify-center border-b border-ink-800 transition-colors hover:bg-ink-900"
        aria-label="Toggle sidebar"
      >
        <LogoMark />
      </button>
      <nav className="flex flex-1 flex-col gap-1 py-3">
        {navItems.map((item) => {
          const active = pathname === item.href || pathname.startsWith(`${item.href}/`);
          const Icon = item.icon;
          return (
            <Link
              key={item.href}
              href={item.href}
              aria-label={item.label}
              aria-current={active ? "page" : undefined}
              title={item.label}
              className={cn(
                "relative mx-1 flex h-11 w-12 items-center justify-center rounded-[6px] text-ink-300 transition-colors hover:bg-ink-900 hover:text-ink-0",
                active && "bg-ink-800 text-ink-0 before:absolute before:left-0 before:top-2 before:h-7 before:w-1 before:rounded-r-full before:bg-amber-400"
              )}
            >
              <Icon className="h-6 w-6" />
            </Link>
          );
        })}
      </nav>
      <div className="flex items-center justify-center border-t border-ink-800 py-2">
        <GlobalRunningIndicator />
      </div>
      <div className="flex h-16 items-center justify-center border-t border-ink-800">
        <div className="flex h-8 w-8 items-center justify-center rounded-full bg-amber-500 font-mono text-[11px] font-semibold text-ink-1000">
          {initials(user)}
        </div>
      </div>
    </aside>
  );
}
