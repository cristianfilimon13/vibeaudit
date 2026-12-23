import { useState } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { FindingCard } from "@/components/findings/finding-card";

vi.mock("@/components/accepted-risks/mark-as-accepted-risk-modal", () => ({
  MarkAsAcceptedRiskModal: () => null,
}));

const staticFinding = {
  id: "finding-1",
  severity: "HIGH",
  status: "OPEN",
  title: "Dependencies are declared without a committed lockfile",
  description: "Static dependency analyzer found lockfile drift.",
  filePath: "package.json",
  lineNumber: 3,
  codeSnippet: null,
  suggestion: "Commit the lockfile.",
  category: "Dependencies",
  findingRef: "dependencies.readonly:dependency-lockfile.missing",
  source: "STATIC_ANALYZER" as const,
  sourceMetadata: {
    analyzerId: "dependencies.readonly",
    analyzerVersion: "1",
    ruleId: "dependency-lockfile.missing",
    confidence: "high",
    evidence: ["package.json exists but no lockfile was found"],
  },
  analyzerRun: {
    analyzerId: "dependencies.readonly",
    analyzerVersion: "1",
    status: "COMPLETED",
    durationMs: 9,
  },
};

describe("FindingCard", () => {
  it("renders static analyzer source and compact metadata", () => {
    render(<FindingCard finding={staticFinding} />);

    expect(screen.getByText("Static")).toBeInTheDocument();

    fireEvent.click(
      screen.getByText("Dependencies are declared without a committed lockfile")
    );

    expect(screen.getByText("Static analyzer")).toBeInTheDocument();
    expect(screen.getByText("dependencies.readonly@1")).toBeInTheDocument();
    expect(screen.getByText("Rule: dependency-lockfile.missing")).toBeInTheDocument();
    expect(screen.getByText("Confidence: high")).toBeInTheDocument();
    expect(
      screen.getByText("package.json exists but no lockfile was found")
    ).toBeInTheDocument();
  });

  it("shows resolved findings as pending verification", () => {
    const onVerifyFix = vi.fn().mockResolvedValue(undefined);

    render(
      <FindingCard
        finding={{ ...staticFinding, status: "RESOLVED" }}
        onVerifyFix={onVerifyFix}
      />
    );

    expect(screen.getByText("Resolved · ready to re-check")).toBeInTheDocument();
    const verifyButton = screen.getByRole("button", { name: /^verify$/i });
    expect(verifyButton).toBeInTheDocument();
    expect(verifyButton.closest("[aria-expanded]")).toBeNull();
  });

  it("shows fixed findings as locked without verify action", () => {
    render(
      <FindingCard
        finding={{ ...staticFinding, status: "FIXED" }}
        onVerifyFix={vi.fn()}
      />
    );

    expect(screen.getByText("Fixed")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /verify/i })).not.toBeInTheDocument();
  });

  describe("tier presentation", () => {
    // The tier dims the title colour, not the card opacity. Element
    // opacity would drop every text in the card, the details included, below 4.5:1.
    it("dims findings in the resolved tier (fixed) by colour", () => {
      const { container } = render(
        <FindingCard finding={{ ...staticFinding, status: "FIXED" }} />
      );
      expect(container.firstChild).not.toHaveClass("opacity-60");
      expect(screen.getByText(staticFinding.title)).toHaveClass(
        "text-ink-600",
        "dark:text-muted-foreground"
      );
    });

    it("dims accepted-risk findings by colour while keeping their status badge", () => {
      const { container } = render(
        <FindingCard finding={{ ...staticFinding, status: "ACCEPTED_RISK" }} />
      );
      expect(container.firstChild).not.toHaveClass("opacity-60");
      expect(screen.getByText(staticFinding.title)).toHaveClass(
        "text-ink-600",
        "dark:text-muted-foreground"
      );
      // Accepted tier still shows its status chip (only the resolved tier drops it).
      expect(screen.getByText("Accepted")).toBeInTheDocument();
    });

    it("sets no opacity on a dimmed card or on the text inside it", () => {
      render(<FindingCard finding={{ ...staticFinding, status: "FALSE_POSITIVE" }} />);
      fireEvent.click(screen.getByText(staticFinding.title));
      const description = screen.getByText(staticFinding.description);
      for (const node of [screen.getByText(staticFinding.title), description]) {
        for (let el: HTMLElement | null = node; el; el = el.parentElement) {
          expect(el.className).not.toMatch(/(^|\s)opacity-/);
        }
      }
    });

    it("does not dim active findings", () => {
      const { container } = render(<FindingCard finding={staticFinding} />);
      expect(container.firstChild).not.toHaveClass("opacity-60");
      expect(screen.getByText(staticFinding.title)).not.toHaveClass("text-ink-600");
    });

    it("shows the New tier badge for findings introduced this run", () => {
      render(<FindingCard finding={{ ...staticFinding, lineageStatus: "NEW" }} />);
      expect(screen.getByText("✨ New")).toBeInTheDocument();
    });

    it("shows the Resolved tier badge and suppresses the verbose status chip", () => {
      render(
        <FindingCard
          finding={{ ...staticFinding, status: "OPEN", lineageStatus: "RESOLVED" }}
        />
      );
      expect(screen.getByText("Resolved")).toBeInTheDocument();
      expect(screen.queryByText("Resolved · ready to re-check")).toBeNull();
    });
  });

  // The small action links are 3.30:1 (green-600) and 4.47:1
  // (amber-600) on white. green-700 and amber-700 pass in light, the 400 steps
  // pass in dark.
  describe("action link contrast", () => {
    it("uses passing colour pairs for the status actions", () => {
      render(
        <FindingCard
          projectId="project-1"
          finding={staticFinding}
          onStatusChange={() => {}}
        />
      );
      fireEvent.click(screen.getByText(staticFinding.title));

      const resolved = screen.getByRole("button", { name: "Mark as Resolved" });
      expect(resolved).toHaveClass("text-green-700", "dark:text-green-400");
      expect(resolved).not.toHaveClass("text-green-600");

      const accepted = screen.getByRole("button", { name: "Mark as Accepted Risk" });
      expect(accepted).toHaveClass("text-amber-700", "dark:text-amber-400");
      expect(accepted).not.toHaveClass("text-amber-600");
    });
  });

  // A status change removes the button the user pressed. Focus must
  // land on the card's own toggle, not drop to the body.
  describe("focus after a status change", () => {
    function toggle() {
      return screen.getByRole("button", { name: new RegExp(staticFinding.title) });
    }

    // The card cannot change its own status: a harness plays the parent that
    // re-renders it with the new finding after the PATCH lands.
    function StatefulCard({ initialStatus = "OPEN" }: { initialStatus?: string }) {
      const [finding, setFinding] = useState({ ...staticFinding, status: initialStatus });
      return (
        <FindingCard
          projectId="project-1"
          finding={finding}
          onStatusChange={(_id, status) => setFinding((f) => ({ ...f, status }))}
          onVerifyFix={async () => setFinding((f) => ({ ...f, status: "FIXED" }))}
        />
      );
    }

    it.each([["Mark as Resolved"], ["False Positive"]])(
      "moves focus to the toggle after %s",
      (action) => {
        render(<StatefulCard />);
        fireEvent.click(toggle());

        const button = screen.getByRole("button", { name: action });
        button.focus();
        fireEvent.click(button);

        expect(screen.queryByRole("button", { name: action })).not.toBeInTheDocument();
        expect(toggle()).toHaveFocus();
      }
    );

    it("moves focus to the toggle after Verify removes the Verify button", async () => {
      render(<StatefulCard initialStatus="RESOLVED" />);

      const verify = screen.getByRole("button", { name: /^verify$/i });
      verify.focus();
      fireEvent.click(verify);

      await waitFor(() =>
        expect(screen.queryByRole("button", { name: /verify/i })).not.toBeInTheDocument()
      );
      expect(toggle()).toHaveFocus();
    });

    it("does not steal focus on the first render", () => {
      render(<StatefulCard />);
      expect(toggle()).not.toHaveFocus();
    });

    it("does not steal focus when the status changes without a user action", () => {
      const { rerender } = render(
        <FindingCard projectId="project-1" finding={staticFinding} onStatusChange={() => {}} />
      );
      rerender(
        <FindingCard
          projectId="project-1"
          finding={{ ...staticFinding, status: "RESOLVED" }}
          onStatusChange={() => {}}
        />
      );
      expect(toggle()).not.toHaveFocus();
    });
  });
});
