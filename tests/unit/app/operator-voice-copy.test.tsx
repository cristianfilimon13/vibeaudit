import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

// The product speaks to the operator, who is also the user. It
// never talks like a vendor that runs the instance.
const captureException = vi.hoisted(() => vi.fn());

vi.mock("@sentry/nextjs", () => ({ captureException }));
vi.mock("next/font/google", () => ({
  Geist: () => ({ variable: "--font-sans" }),
  Geist_Mono: () => ({ variable: "--font-mono" }),
}));
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
}));

import GlobalError from "@/app/global-error";
import { metadata } from "@/app/layout";
import NotFound from "@/app/not-found";
import { AddProjectCard } from "@/components/redesign/projects/add-project-card";
import { SecretsRedactedBadge } from "@/components/redesign/primitives/secrets-redacted-badge";

describe("operator voice copy", () => {
  it("GlobalError names VibeAudit and points to the server logs", () => {
    const reset = vi.fn();
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // GlobalError renders its own <html>, so it mounts on the document. In
      // RTL's default <div> container React warns that <html> cannot be a
      // child of <div>.
      render(<GlobalError error={new Error("boom")} reset={reset} />, {
        container: document,
      });
      expect(consoleError).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }

    expect(screen.getByRole("heading", { name: "VibeAudit hit an error" })).toBeInTheDocument();
    expect(
      screen.getByText("Reload the page. If the error comes back, check the server logs.")
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Reload page" }));
    expect(reset).toHaveBeenCalledTimes(1);
  });

  it("NotFound says the page doesn't exist and links back to the dashboard", () => {
    render(<NotFound />);

    expect(screen.getByText("This page doesn't exist.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Back to dashboard" })).toHaveAttribute(
      "href",
      "/dashboard"
    );
  });

  it("the root metadata describes a self-hosted audit", () => {
    expect(metadata.description).toBe(
      "Self-hosted code audit. 16 domains, a grade and findings for each."
    );
  });

  it("AddProjectCard lists only the sources that exist", () => {
    render(<AddProjectCard />);

    expect(screen.getByText("filesystem · github")).toBeInTheDocument();
  });

  it("the secrets badge title says VibeAudit redacts the secrets", () => {
    render(<SecretsRedactedBadge count={2} />);

    expect(screen.getByTestId("secrets-redacted-badge")).toHaveAttribute(
      "title",
      "VibeAudit redacts detected secrets (API keys, env vars, connection strings) before it stores the report. It does not keep the raw values."
    );
  });
});
