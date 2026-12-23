import { render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A11y H-01: a control that shows only an icon needs an accessible name, or a
// screen reader announces a bare "link" or "button".

const setSidebarContext = vi.hoisted(() => vi.fn());
// One router object, as in Next.js: a new object per render would re-run the
// settings page's fetch effect.
const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("next/navigation", () => ({
  useRouter: () => router,
  usePathname: () => "/projects/alpha-app",
}));
vi.mock("next-auth/react", () => ({ useSession: () => ({ data: null }) }));
vi.mock("@/components/redesign", () => ({
  useSidebar: () => ({ setContext: setSidebarContext }),
}));
// The settings cards fetch their own data; this test reads only the page header.
vi.mock("@/components/projects/project-form", () => ({ ProjectForm: () => null }));
vi.mock("@/components/projects/api-budget-card", () => ({ ApiBudgetCard: () => null }));
vi.mock("@/components/projects/byok-project-card", () => ({ ByokProjectCard: () => null }));
vi.mock("@/components/redesign/projects/settings/change-source-modal", () => ({
  ChangeSourceModal: () => null,
}));

import AcceptedRisksPage from "@/app/(dashboard)/projects/[projectSlug]/accepted-risks/page";
import ComparePickPage from "@/app/(dashboard)/projects/[projectSlug]/compare/page";
import PromptsClient from "@/app/(dashboard)/projects/[projectSlug]/prompts/prompts-client";
import ProjectSettingsPage from "@/app/(dashboard)/projects/[projectSlug]/settings/page";
import { ProjectRouteProvider } from "@/components/routing/project-route-provider";

const PROJECT_ID = "proj-1";
const PROJECT_SLUG = "alpha-app";

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function acceptedRisk(arId: string) {
  return {
    id: `id-${arId}`,
    arId,
    title: `Risk ${arId}`,
    description: null,
    domains: ["ACCESSIBILITY"],
    expiresAt: null,
    createdAt: "2026-11-20T10:00:00.000Z",
  };
}

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function renderInProject(page: ReactNode) {
  return render(
    <ProjectRouteProvider
      projectId={PROJECT_ID}
      projectSlug={PROJECT_SLUG}
      runSlugToId={{}}
      runIdToSlug={{}}
    >
      {page}
    </ProjectRouteProvider>
  );
}

async function expectBackToProjectLink() {
  const link = await screen.findByRole("link", { name: "Back to project" });
  expect(link).toHaveAttribute("href", `/projects/${PROJECT_SLUG}`);
}

describe("icon-only controls have an accessible name", () => {
  it("Accepted Risks: the back arrow and each card's edit and delete buttons", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ data: [acceptedRisk("AR-001"), acceptedRisk("AR-002")] })
    );
    renderInProject(<AcceptedRisksPage />);

    await expectBackToProjectLink();
    // The risk ID keeps the names unique when the page lists several cards.
    for (const arId of ["AR-001", "AR-002"]) {
      expect(await screen.findByRole("button", { name: `Edit ${arId}` })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: `Delete ${arId}` })).toBeInTheDocument();
    }
  });

  it("Project Settings: the back arrow", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        id: PROJECT_ID,
        name: "Alpha",
        repoPath: "/repos/alpha",
        repoType: "filesystem",
        installationId: null,
        githubRepoId: null,
        branch: "main",
        description: null,
        useByok: false,
        githubAppSlug: null,
      })
    );
    renderInProject(<ProjectSettingsPage />);

    await expectBackToProjectLink();
  });

  it("Audit Prompts: the back arrow", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ data: [] }));
    renderInProject(<PromptsClient />);

    await expectBackToProjectLink();
  });

  it("Compare: the swap button", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ data: [] }));
    renderInProject(<ComparePickPage />);

    expect(await screen.findByRole("button", { name: "Swap runs" })).toBeInTheDocument();
  });
});
