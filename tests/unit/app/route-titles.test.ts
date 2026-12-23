import type { Metadata } from "next";
import { resolveTitle } from "next/dist/lib/metadata/resolvers/resolve-title";
import { beforeEach, describe, expect, it, vi } from "vitest";

// A11y M-03: every route had the same document title, "VibeAudit". A screen
// reader announces the title on navigation, and the tab list shows it, so each
// route names itself in front of the root "· VibeAudit" suffix.
//
// The title of a route is the result of its whole segment chain: a layout
// whose title is a plain string clears the root template for every segment
// below it. So these tests compose the chain, not one segment's metadata alone.

const mockAuth = vi.hoisted(() => vi.fn());
const mockFindFirst = vi.hoisted(() => vi.fn());

vi.mock("next/font/google", () => ({
  Geist: () => ({ variable: "--font-sans" }),
  Geist_Mono: () => ({ variable: "--font-mono" }),
}));
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined }),
}));
vi.mock("@/lib/auth", () => ({ auth: mockAuth }));
vi.mock("@/lib/prisma", () => ({
  prisma: { project: { findFirst: mockFindFirst }, user: { count: vi.fn() } },
}));

type Params = Record<string, string>;
type MetadataModule = {
  metadata?: Metadata;
  generateMetadata?: (props: { params: Promise<Params> }) => Promise<Metadata>;
};
/** One item per route segment, root first, page last. `null` is a segment with no metadata. */
type Chain = Array<() => Promise<MetadataModule | null>>;

const none = async () => null;
const root = () => import("@/app/layout");
const projects = () => import("@/app/(dashboard)/projects/layout");
const project = () => import("@/app/(dashboard)/projects/[projectSlug]/layout");
const run = () => import("@/app/(dashboard)/projects/[projectSlug]/runs/[runSlug]/layout");

/**
 * The document title Next renders for the chain. Each title goes through the
 * installed Next's own `resolveTitle`. The loop copies how `accumulateMetadata`
 * (next/dist/lib/metadata/resolve-metadata.js) hands the template down: after
 * every segment but the last two, the next template is the template of the
 * resolved title, and a plain string title resolves to `template: null`. The
 * full resolver cannot load here: it requires `server-only`.
 */
async function documentTitle(chain: Chain, params: Params = {}) {
  let resolved: ReturnType<typeof resolveTitle> | null = null;
  let template: string | null = null;
  for (const [index, load] of chain.entries()) {
    const mod = await load();
    const metadata = mod?.generateMetadata
      ? await mod.generateMetadata({ params: Promise.resolve(params) })
      : mod?.metadata;
    if (metadata && "title" in metadata) resolved = resolveTitle(metadata.title, template);
    if (index < chain.length - 2) template = resolved?.template ?? null;
  }
  return resolved?.absolute;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockAuth.mockResolvedValue({ user: { id: "user-1" } });
  mockFindFirst.mockResolvedValue({ name: "Acme API" });
});

describe("route titles", () => {
  it("titles a route with no title of its own with the product name", async () => {
    expect(await documentTitle([root, none, none])).toBe("VibeAudit");
  });

  it.each<[string, Chain, string]>([
    [
      "dashboard",
      [root, none, () => import("@/app/(dashboard)/dashboard/layout"), none],
      "Dashboard · VibeAudit",
    ],
    ["projects list", [root, none, projects, none], "Projects · VibeAudit"],
    [
      "new project",
      [root, none, projects, none, () => import("@/app/(dashboard)/projects/new/page")],
      "New project · VibeAudit",
    ],
    [
      "account settings",
      [root, none, none, () => import("@/app/(dashboard)/settings/page")],
      "Settings · VibeAudit",
    ],
    [
      "GitHub App setup",
      [root, none, none, none, () => import("@/app/(dashboard)/settings/github-app/page")],
      "GitHub App · VibeAudit",
    ],
    ["sign in", [root, none, none, () => import("@/app/auth/login/page")], "Sign in · VibeAudit"],
    [
      "registration",
      [root, none, none, () => import("@/app/auth/register/page")],
      "Create account · VibeAudit",
    ],
    [
      "sign-in error",
      [root, none, none, () => import("@/app/auth/error/page")],
      "Sign-in error · VibeAudit",
    ],
    [
      "quality review help",
      [root, none, none, () => import("@/app/help/quality-review/page")],
      "Quality review · VibeAudit",
    ],
  ])("titles the %s route", async (_route, chain, title) => {
    expect(await documentTitle(chain)).toBe(title);
  });

  const projectParams = { projectSlug: "acme-api" };
  const runParams = { ...projectParams, runSlug: "2026-11-25" };

  it.each<[string, Chain, Params, string]>([
    ["project overview", [root, none, projects, project, none], projectParams, "Acme API · VibeAudit"],
    [
      "accepted risks",
      [
        root,
        none,
        projects,
        project,
        () => import("@/app/(dashboard)/projects/[projectSlug]/accepted-risks/layout"),
        none,
      ],
      projectParams,
      "Accepted risks · Acme API · VibeAudit",
    ],
    [
      "compare",
      [
        root,
        none,
        projects,
        project,
        () => import("@/app/(dashboard)/projects/[projectSlug]/compare/layout"),
        none,
      ],
      projectParams,
      "Compare runs · Acme API · VibeAudit",
    ],
    [
      "run comparison",
      [
        root,
        none,
        projects,
        project,
        () => import("@/app/(dashboard)/projects/[projectSlug]/compare/layout"),
        none,
        () =>
          import(
            "@/app/(dashboard)/projects/[projectSlug]/compare/[runASlug]/[runBSlug]/layout"
          ),
        none,
      ],
      { ...projectParams, runASlug: "2026-11-25", runBSlug: "2026-11-20" },
      "Compare Run 2026-11-25 and Run 2026-11-20 · Acme API · VibeAudit",
    ],
    [
      "project settings",
      [
        root,
        none,
        projects,
        project,
        () => import("@/app/(dashboard)/projects/[projectSlug]/settings/layout"),
        none,
      ],
      projectParams,
      "Settings · Acme API · VibeAudit",
    ],
    [
      "prompts",
      [
        root,
        none,
        projects,
        project,
        none,
        () => import("@/app/(dashboard)/projects/[projectSlug]/prompts/page"),
      ],
      projectParams,
      "Prompts · Acme API · VibeAudit",
    ],
    [
      "run report",
      [root, none, projects, project, none, run, none],
      runParams,
      "Run 2026-11-25 · Acme API · VibeAudit",
    ],
    [
      "run findings",
      [
        root,
        none,
        projects,
        project,
        none,
        run,
        () => import("@/app/(dashboard)/projects/[projectSlug]/runs/[runSlug]/findings/layout"),
        none,
      ],
      runParams,
      "Findings · Run 2026-11-25 · Acme API · VibeAudit",
    ],
    [
      "domain detail",
      [
        root,
        none,
        projects,
        project,
        none,
        run,
        none,
        () =>
          import("@/app/(dashboard)/projects/[projectSlug]/runs/[runSlug]/domains/[domain]/layout"),
        none,
      ],
      { ...runParams, domain: "security" },
      "Security · Run 2026-11-25 · Acme API · VibeAudit",
    ],
    [
      "domain comparison",
      [
        root,
        none,
        projects,
        project,
        none,
        run,
        none,
        () =>
          import("@/app/(dashboard)/projects/[projectSlug]/runs/[runSlug]/domains/[domain]/layout"),
        () =>
          import(
            "@/app/(dashboard)/projects/[projectSlug]/runs/[runSlug]/domains/[domain]/compare/layout"
          ),
        none,
      ],
      { ...runParams, domain: "security" },
      "Compare Security · Run 2026-11-25 · Acme API · VibeAudit",
    ],
  ])("titles the %s route with the project name", async (_route, chain, params, title) => {
    expect(await documentTitle(chain, params)).toBe(title);
    expect(mockFindFirst).toHaveBeenCalledWith({
      where: { slug: "acme-api", userId: "user-1", deletedAt: null },
      select: { name: true },
    });
  });

  it("gives no title for a project that is not the user's", async () => {
    mockFindFirst.mockResolvedValue(null);
    const { generateMetadata } = await project();
    expect(await generateMetadata({ params: Promise.resolve(projectParams) })).toEqual({});
  });
});
