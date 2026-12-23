/**
 * AGPL-3.0 §13: every signed-in page and every help page offers the
 * source. The offer lives in the two layouts, so each one must render it.
 */
import type { ReactNode } from "react";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({
  auth: vi.fn().mockResolvedValue({ user: { id: "user-1", name: "Ana", email: "ana@example.test" } }),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: { project: { findMany: vi.fn().mockResolvedValue([]) } },
}));
// The chrome around the page is not under test here.
vi.mock("@/components/redesign/chrome/rail", () => ({ Rail: () => null }));
vi.mock("@/components/redesign/chrome/sidebar-panel", () => ({ SidebarPanel: () => null }));
vi.mock("@/components/layout/mobile-nav", () => ({ MobileNav: () => null }));
vi.mock("@/components/redesign/chrome/sidebar-context", () => ({
  SidebarProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/components/active-runs/active-runs-context", () => ({
  ActiveRunsProvider: ({ children }: { children: ReactNode }) => children,
}));

import DashboardLayout from "@/app/(dashboard)/layout";
import HelpLayout from "@/app/help/layout";
import { getSourceCodeUrl } from "@/lib/source-url";

function expectSourceOffer() {
  expect(screen.getByRole("contentinfo")).toHaveTextContent("free software under the AGPL-3.0");
  expect(screen.getByRole("link", { name: "Source" })).toHaveAttribute("href", getSourceCodeUrl());
}

// "Under the page" means after it in the document: a footer above the page
// content would still be present, so presence alone proves nothing.
function expectOfferAfter(pageText: string) {
  const page = screen.getByText(pageText);
  const footer = screen.getByRole("contentinfo");

  expect(page.compareDocumentPosition(footer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
}

describe("the AGPL source offer in the layouts", () => {
  it("the dashboard layout renders it under the page", async () => {
    render(await DashboardLayout({ children: <p>page</p> }));

    expectOfferAfter("page");
    expectSourceOffer();
  });

  it("the help layout renders it under the page", () => {
    render(<HelpLayout>{<p>help page</p>}</HelpLayout>);

    expectOfferAfter("help page");
    expectSourceOffer();
  });
});
