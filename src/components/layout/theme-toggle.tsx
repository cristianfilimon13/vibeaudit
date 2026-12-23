"use client";

import { useTheme } from "next-themes";
import { Moon, Sun } from "lucide-react";
import { Button } from "@/components/ui/button";

// Both callers (the sidebar panel and the phone tray) sit on the ink surface.
// The ghost Button hovers to bg-accent, near white in the light theme, so the
// hover stays dark here, like SignOutButton in the tray.
export function ThemeToggle() {
  const { setTheme, resolvedTheme } = useTheme();

  return (
    <Button
      variant="ghost"
      size="sm"
      className="w-full justify-start gap-3 px-3 text-ink-300 hover:bg-ink-900 hover:text-ink-0 dark:hover:bg-ink-900"
      onClick={() => setTheme(resolvedTheme === "dark" ? "light" : "dark")}
    >
      <Sun className="h-4 w-4 dark:hidden" />
      <Moon className="hidden h-4 w-4 dark:block" />
      <span className="dark:hidden">Dark mode</span>
      <span className="hidden dark:block">Light mode</span>
    </Button>
  );
}
