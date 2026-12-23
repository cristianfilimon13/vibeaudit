import type { CleanupEffort } from "@/lib/findings/grade";
import type { SeverityCounts } from "@/lib/redesign/severity";

// Frozen data for the mobile shell reference. Imported by the harness
// (src/app/visual-harness/mobile-shell/page.tsx) and by the spec
// (tests/visual/mobile-shell.spec.ts). Nothing here reads a clock:
// every date and every "ago" is a fixed string.

export interface MobileShellFixtureProject {
  name: string;
  repoPath: string;
  branch: string;
  grade: string;
  cleanupEffort: CleanupEffort;
  findingCount: number;
  severityCounts: SeverityCounts;
  lastCompletedOn: string;
}

export const fixture = {
  user: { name: "Mara Ionescu", email: "mara.ionescu@example.com" },
  // The menu is open and Projects is the current section.
  initialOpen: true,
  pathname: "/projects",
  activeNavLabel: "Projects",
  signOutLabel: "Sign out",
  sourceUrl: "https://github.com/cristianfilimon13/vibeaudit",
  page: {
    title: "Projects",
    meta: "3 projects · 0 new · last audit 3h ago",
    summaryTitle: "All projects · last runs",
    summaryMeta: "131 findings across 3 projects",
    searchPlaceholder: "Search projects by name or path…",
  },
  projects: [
    {
      name: "Lumen Billing",
      repoPath: "github.com/mara-dev/lumen-billing",
      branch: "main",
      grade: "C",
      cleanupEffort: "M",
      findingCount: 47,
      severityCounts: { critical: 2, high: 9, medium: 18, low: 14, info: 4 },
      lastCompletedOn: "24 nov 2026",
    },
    {
      name: "relay-api",
      repoPath: "/srv/repos/relay-api",
      branch: "develop",
      grade: "B",
      cleanupEffort: "S",
      findingCount: 21,
      severityCounts: { high: 3, medium: 8, low: 7, info: 3 },
      lastCompletedOn: "22 nov 2026",
    },
    {
      name: "pocket-crm",
      repoPath: "github.com/mara-dev/pocket-crm",
      branch: "main",
      grade: "D",
      cleanupEffort: "L",
      findingCount: 63,
      severityCounts: { critical: 4, high: 15, medium: 22, low: 17, info: 5 },
      lastCompletedOn: "19 nov 2026",
    },
  ] satisfies MobileShellFixtureProject[],
};
