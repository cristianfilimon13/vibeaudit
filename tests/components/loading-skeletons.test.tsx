import { render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A11y M-03 (2026-11-28 audit): each page skeleton was a bare `animate-pulse`
// block, so a screen reader user heard nothing while the page loaded.

const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("next/navigation", () => ({
  useRouter: () => router,
  usePathname: () => "/projects/alpha-app",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("next-auth/react", () => ({ useSession: () => ({ data: null }) }));
vi.mock("@/components/redesign", () => ({
  useSidebar: () => ({ setContext: vi.fn() }),
}));

import AcceptedRisksPage from "@/app/(dashboard)/projects/[projectSlug]/accepted-risks/page";
import PromptsClient from "@/app/(dashboard)/projects/[projectSlug]/prompts/prompts-client";
import ProjectSettingsPage from "@/app/(dashboard)/projects/[projectSlug]/settings/page";
import ProjectsPage from "@/app/(dashboard)/projects/page";
import { ProjectRouteProvider } from "@/components/routing/project-route-provider";

// Node 22+ leaks an incomplete globalThis.localStorage into window in jsdom
// (same stub as projects-page-search.test.tsx). The Projects page reads it.
function installLocalStorageStub() {
  const store = new Map<string, string>();
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    value: {
      get length() {
        return store.size;
      },
      clear: () => store.clear(),
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, String(value)),
      removeItem: (key: string) => void store.delete(key),
      key: (index: number) => Array.from(store.keys())[index] ?? null,
    } satisfies Storage,
  });
}

beforeEach(() => {
  installLocalStorageStub();
  // Never resolves: the page stays in its loading state.
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function renderInProject(page: ReactNode) {
  return render(
    <ProjectRouteProvider
      projectId="proj-1"
      projectSlug="alpha-app"
      runSlugToId={{}}
      runIdToSlug={{}}
    >
      {page}
    </ProjectRouteProvider>
  );
}

describe("page skeletons announce what is loading", () => {
  it("Projects", () => {
    render(<ProjectsPage />);
    expect(screen.getByRole("status")).toHaveTextContent("Loading projects");
  });

  it("Accepted risks", () => {
    renderInProject(<AcceptedRisksPage />);
    expect(screen.getByRole("status")).toHaveTextContent("Loading accepted risks");
  });

  it("Audit prompts", () => {
    renderInProject(<PromptsClient />);
    expect(screen.getByRole("status")).toHaveTextContent("Loading audit prompts");
  });

  it("Project settings", () => {
    renderInProject(<ProjectSettingsPage />);
    expect(screen.getByRole("status")).toHaveTextContent("Loading project settings");
  });
});
