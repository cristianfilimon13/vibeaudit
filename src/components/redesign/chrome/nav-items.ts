import { FolderGit2, History, Settings, type LucideIcon } from "lucide-react";

export interface NavItem {
  href: string;
  label: string;
  icon: LucideIcon;
}

// The primary sections, in order. The desktop Rail and the phone MobileNav
// both read this list, so their labels never drift apart.
export const navItems: NavItem[] = [
  { href: "/projects", label: "Projects", icon: FolderGit2 },
  { href: "/dashboard", label: "Runs", icon: History },
  { href: "/settings", label: "Settings", icon: Settings },
];
