"use client";

import { useEffect, useId, useRef, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Menu, X } from "lucide-react";
import { SignOutButton } from "@/components/auth/sign-out-button";
import { ThemeToggle } from "@/components/layout/theme-toggle";
import { LogoMark } from "@/components/redesign/chrome/logo-mark";
import { navItems } from "@/components/redesign/chrome/nav-items";
import { cn } from "@/lib/utils";

interface MobileNavProps {
  user: {
    name?: string | null;
    email?: string | null;
  };
  /** Visual harness seam: mount with the menu open. */
  initialOpen?: boolean;
  /** Visual harness seam: replaces usePathname() for the active link and the close on navigation. */
  pathname?: string;
}

function isActivePath(pathname: string, href: string) {
  return pathname === href || pathname.startsWith(`${href}/`);
}

// Same rule as the Rail's avatar.
function initials(user: MobileNavProps["user"]) {
  const source = user.name || user.email || "?";
  const parts = source.split(/\s+/).filter(Boolean);
  if (parts.length > 1) return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  return source.slice(0, 2).toUpperCase();
}

/**
 * The phone shell (below md): a header bar on the Rail's dark surface and a
 * tray that drops from under it. The page stays in view, dimmed. The tray is a
 * disclosure, not a dialog: no focus trap, and focus that leaves the header
 * and the tray closes it. Escape, a tap on the page, a nav link and a route
 * change close it too.
 */
export function MobileNav({ user, initialOpen = false, pathname: pathnameOverride }: MobileNavProps) {
  const routePathname = usePathname();
  const pathname = pathnameOverride ?? routePathname;

  const [open, setOpen] = useState(initialOpen);
  // Close on navigation: the open state belongs to one pathname, and a new
  // pathname resets it during render (no effect).
  const [menuPathname, setMenuPathname] = useState(pathname);
  if (pathname !== menuPathname) {
    setMenuPathname(pathname);
    setOpen(false);
  }

  const panelId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const wasOpen = useRef(open);

  // A close that hides the focused link, or drops focus on the body, puts
  // focus back on the menu button.
  useEffect(() => {
    const was = wasOpen.current;
    wasOpen.current = open;
    if (!was || open) return;
    const active = document.activeElement;
    if (active === document.body || panelRef.current?.contains(active)) {
      triggerRef.current?.focus();
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;

    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setOpen(false);
      triggerRef.current?.focus();
    }

    function onFocusIn(event: FocusEvent) {
      const root = rootRef.current;
      if (root && event.target instanceof Node && !root.contains(event.target)) {
        setOpen(false);
      }
    }

    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("focusin", onFocusIn);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("focusin", onFocusIn);
    };
  }, [open]);

  const close = () => setOpen(false);

  return (
    <div ref={rootRef} className="relative z-40 shrink-0 md:hidden">
      <div className="flex h-14 items-center gap-1 border-b border-ink-800 bg-ink-1000 pl-4 pr-1.5 text-ink-100">
        <Link
          href="/dashboard"
          onClick={close}
          className="flex h-10 items-center gap-2 rounded-[6px] px-1 text-sm font-semibold tracking-tight text-ink-0 outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
        >
          <LogoMark className="h-6 w-6" />
          VibeAudit
        </Link>
        <button
          ref={triggerRef}
          type="button"
          aria-label="Menu"
          aria-expanded={open}
          aria-controls={panelId}
          onClick={() => setOpen((value) => !value)}
          className="ml-auto flex h-11 w-11 shrink-0 items-center justify-center rounded-[6px] text-ink-300 outline-none transition-colors hover:bg-ink-900 hover:text-ink-0 focus-visible:ring-[3px] focus-visible:ring-ring/50"
        >
          <span className="relative h-5 w-5">
            <Menu
              aria-hidden="true"
              className={cn(
                "absolute inset-0 h-5 w-5 transition-[opacity,rotate,scale] duration-150 ease-out motion-reduce:transition-none",
                open && "-rotate-90 scale-75 opacity-0"
              )}
            />
            <X
              aria-hidden="true"
              className={cn(
                "absolute inset-0 h-5 w-5 transition-[opacity,rotate,scale] duration-150 ease-out motion-reduce:transition-none",
                !open && "rotate-90 scale-75 opacity-0"
              )}
            />
          </span>
        </button>
      </div>

      <div
        aria-hidden="true"
        hidden={!open}
        onClick={close}
        className="fixed inset-x-0 bottom-0 top-14 z-30 bg-ink-1000/45 transition-[opacity,display] transition-discrete duration-200 ease-out starting:opacity-0 [&[hidden]]:opacity-0 [&[hidden]]:duration-150"
      />

      {/* The tray is fixed, so a page scroll never moves it. On a viewport
          shorter than the tray it scrolls inside itself, below the 3.5rem
          header, so the last rows (Sign out) stay reachable. */}
      <div
        ref={panelRef}
        id={panelId}
        hidden={!open}
        className="fixed inset-x-0 top-14 z-40 max-h-[calc(100dvh-3.5rem)] overflow-y-auto overscroll-contain rounded-b-[12px] border-b border-ink-800 bg-ink-1000 text-ink-100 shadow-[0_18px_40px_rgba(11,10,9,.28)] transition-[opacity,translate,display] transition-discrete duration-200 ease-[cubic-bezier(.23,1,.32,1)] starting:-translate-y-2 starting:opacity-0 motion-reduce:transition-[opacity,display] [&[hidden]]:-translate-y-2 [&[hidden]]:opacity-0 [&[hidden]]:duration-150"
      >
        <nav aria-label="Primary" className="p-2">
          <ul className="space-y-0.5">
            {navItems.map((item) => {
              const active = isActivePath(pathname, item.href);
              const Icon = item.icon;
              return (
                <li key={item.href}>
                  <Link
                    href={item.href}
                    aria-current={active ? "page" : undefined}
                    onClick={close}
                    className={cn(
                      "relative flex h-12 items-center gap-3 rounded-[8px] px-3 text-[15px] font-medium text-ink-300 outline-none transition-colors hover:bg-ink-900 hover:text-ink-0 focus-visible:ring-[3px] focus-visible:ring-ring/50",
                      active &&
                        "bg-ink-800 text-ink-0 before:absolute before:left-0 before:top-3 before:h-6 before:w-1 before:rounded-r-full before:bg-amber-400"
                    )}
                  >
                    <Icon aria-hidden="true" className="h-[18px] w-[18px]" />
                    {item.label}
                  </Link>
                </li>
              );
            })}
          </ul>
        </nav>

        <div className="border-t border-ink-800 p-2">
          <ThemeToggle />
        </div>

        <div className="flex items-center gap-3 border-t border-ink-800 py-2 pl-4 pr-2">
          <span
            aria-hidden="true"
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-amber-500 font-mono text-[10px] font-semibold text-ink-1000"
          >
            {initials(user)}
          </span>
          <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-ink-400">
            {user.email}
          </span>
          {/* The ghost Button hovers to bg-accent, near white in the light
              theme. On the ink surface the hover stays dark. */}
          <SignOutButton className="text-ink-300 hover:bg-ink-900 hover:text-ink-0 dark:hover:bg-ink-900" />
        </div>
      </div>
    </div>
  );
}
