import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import {
  DomainFindingsGroup,
  type DomainFindingData,
} from "@/components/redesign/findings/domain-findings-group";

const project = {
  repoType: "github_app",
  repoPath: "https://github.com/foo/bar",
  branch: "main",
};

function makeFinding(
  id: string,
  title: string,
  status = "OPEN",
  lineageStatus: string | null = null
): DomainFindingData {
  return {
    id,
    ref: `S-${id}`,
    severity: "HIGH",
    status,
    title,
    description: `Description for ${title}`,
    filePath: "src/x.ts:10",
    rawFilePath: "src/x.ts",
    lineNumber: 10,
    codeSnippet: null,
    suggestion: null,
    scoreImpact: 4,
    lineageStatus,
  };
}

describe("DomainFindingsGroup tier rendering", () => {
  it("renders Active, Accepted risk, Resolved / Fixed in order", () => {
    render(
      <DomainFindingsGroup
        domain="SECURITY"
        grade="B"
        findings={[
          makeFinding("accepted", "Accepted finding", "ACCEPTED_RISK"),
          makeFinding("resolved", "Resolved finding", "OPEN", "RESOLVED"),
          makeFinding("active", "Active finding", "OPEN", "NEW"),
          makeFinding("fixed", "Fixed finding", "FIXED", "CARRIED_OVER"),
        ]}
        project={project}
        runBranch="main"
        openId={null}
        onToggle={() => {}}
      />
    );

    const text = document.body.textContent ?? "";
    expect(text.indexOf("Active")).toBeLessThan(text.indexOf("Accepted risk"));
    expect(text.indexOf("Accepted risk")).toBeLessThan(text.indexOf("Resolved / Fixed"));
    expect(text.indexOf("Active finding")).toBeLessThan(text.indexOf("Accepted finding"));
    expect(text.indexOf("Accepted finding")).toBeLessThan(text.indexOf("Resolved finding"));
    expect(screen.getByText("✨ New")).toBeInTheDocument();
    expect(screen.getByText("Resolved")).toBeInTheDocument();
    expect(screen.getAllByText("Fixed").length).toBeGreaterThanOrEqual(1);
  });

  it("dims accepted and resolved rows", () => {
    render(
      <DomainFindingsGroup
        domain="SECURITY"
        grade="B"
        findings={[
          makeFinding("active", "Active finding"),
          makeFinding("accepted", "Accepted finding", "ACCEPTED_RISK"),
          makeFinding("resolved", "Resolved finding", "OPEN", "RESOLVED"),
        ]}
        project={project}
        runBranch={null}
        openId={null}
        onToggle={() => {}}
      />
    );

    // A11y M-05: a dimmed tier mutes the title colour, not the row opacity.
    expect(screen.getByText("Active finding")).not.toHaveClass("text-ink-600");
    expect(screen.getByText("Accepted finding")).toHaveClass("text-ink-600", "dark:text-muted-foreground");
    expect(screen.getByText("Resolved finding")).toHaveClass("text-ink-600", "dark:text-muted-foreground");
  });

  it("shows fixed, not new, for fixed findings introduced in the current run", () => {
    render(
      <DomainFindingsGroup
        domain="SECURITY"
        grade="B"
        findings={[
          makeFinding("fixed-new", "Fixed current-run finding", "FIXED", "NEW"),
        ]}
        project={project}
        runBranch={null}
        openId={null}
        onToggle={() => {}}
      />
    );

    expect(screen.getByText("Resolved / Fixed")).toBeInTheDocument();
    expect(screen.getByText("Fixed")).toBeInTheDocument();
    expect(screen.queryByText("✨ New")).not.toBeInTheDocument();
  });

  it("shows empty-active notice and lineage age badge", () => {
    render(
      <DomainFindingsGroup
        domain="SECURITY"
        grade="B"
        findings={[
          {
            ...makeFinding("accepted", "Accepted finding", "ACCEPTED_RISK"),
            firstSeenAt: "2026-05-22T00:00:00.000Z",
            occurrenceCount: 3,
          },
        ]}
        project={project}
        runBranch={null}
        openId={null}
        onToggle={() => {}}
      />
    );

    expect(screen.getByText("Nothing to fix here")).toBeInTheDocument();
    expect(screen.getByText(/since/i)).toBeInTheDocument();
    expect(screen.getByText(/in 3 audits/i)).toBeInTheDocument();
  });
});
