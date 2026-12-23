import { useState } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import {
  DomainFindingsGroup,
  type DomainFindingData,
} from "@/components/redesign/findings/domain-findings-group";

const project = {
  repoType: "github_app",
  repoPath: "https://github.com/foo/bar",
  branch: "main",
};

function makeFinding(id: string, severity: string, title: string): DomainFindingData {
  return {
    id,
    ref: `S-${id}`,
    severity,
    status: "OPEN",
    title,
    description: `Description for ${title}`,
    filePath: "src/x.ts:10",
    rawFilePath: "src/x.ts",
    lineNumber: 10,
    codeSnippet: null,
    suggestion: null,
    scoreImpact: 4,
  };
}

describe("DomainFindingsGroup", () => {
  it("renders header label, grade pill, and count", () => {
    render(
      <DomainFindingsGroup
        domain="SECURITY"
        grade="B"
        findings={[
          makeFinding("1", "CRITICAL", "SQL injection in login"),
          makeFinding("2", "MEDIUM", "Weak password regex"),
          makeFinding("3", "MEDIUM", "Verbose error messages"),
        ]}
        project={project}
        runBranch="main"
        openId={null}
        onToggle={() => {}}
      />,
    );

    expect(screen.getByText("Security")).toBeInTheDocument();
    expect(screen.getByText("3 findings")).toBeInTheDocument();
    expect(screen.getByText("B")).toBeInTheDocument();
    expect(screen.getByText("SQL injection in login")).toBeInTheDocument();
  });

  it("uses singular 'finding' when count is 1", () => {
    render(
      <DomainFindingsGroup
        domain="SECURITY"
        grade="B"
        findings={[makeFinding("1", "HIGH", "One finding")]}
        project={project}
        runBranch={null}
        openId={null}
        onToggle={() => {}}
      />,
    );
    expect(screen.getByText("1 finding")).toBeInTheDocument();
  });

  it("renders empty state when findings is empty", () => {
    render(
      <DomainFindingsGroup
        domain="SECURITY"
        grade={null}
        findings={[]}
        project={project}
        runBranch={null}
        openId={null}
        onToggle={() => {}}
      />,
    );
    expect(screen.getByText("No findings in this domain.")).toBeInTheDocument();
    expect(screen.getByText("0 findings")).toBeInTheDocument();
  });

  it("calls onToggle with the finding id when row is clicked", () => {
    const onToggle = vi.fn();
    render(
      <DomainFindingsGroup
        domain="SECURITY"
        grade="A"
        findings={[makeFinding("xyz", "HIGH", "Click me")]}
        project={project}
        runBranch="main"
        openId={null}
        onToggle={onToggle}
      />,
    );
    fireEvent.click(screen.getByText("Click me"));
    expect(onToggle).toHaveBeenCalledWith("xyz");
  });

  it("falls back to domain key when DOMAIN_META has no entry", () => {
    render(
      <DomainFindingsGroup
        domain="UNKNOWN_DOMAIN"
        grade={null}
        findings={[]}
        project={project}
        runBranch={null}
        openId={null}
        onToggle={() => {}}
      />,
    );
    expect(screen.getByText("UNKNOWN_DOMAIN")).toBeInTheDocument();
  });

  it("renders static-analyzer chip for STATIC_ANALYZER source", () => {
    const finding: DomainFindingData = {
      ...makeFinding("a", "HIGH", "Lint error"),
      source: "STATIC_ANALYZER",
      analyzerRun: { analyzerId: "eslint", analyzerVersion: "8.0" },
    };
    render(
      <DomainFindingsGroup
        domain="SECURITY"
        grade="A"
        findings={[finding]}
        project={project}
        runBranch={null}
        openId={null}
        onToggle={() => {}}
      />,
    );
    expect(screen.getByText("Static analyzer")).toBeInTheDocument();
    expect(screen.getByText("eslint@8.0")).toBeInTheDocument();
  });

  it("keeps resolved and fixed findings visible with status markers", () => {
    render(
      <DomainFindingsGroup
        domain="SECURITY"
        grade="B"
        findings={[
          { ...makeFinding("1", "HIGH", "Resolved finding"), status: "RESOLVED" },
          { ...makeFinding("2", "LOW", "Fixed finding"), status: "FIXED" },
        ]}
        project={project}
        runBranch={null}
        openId={null}
        onToggle={() => {}}
      />,
    );

    expect(screen.getByText("Resolved finding")).toBeInTheDocument();
    expect(screen.getByText("Fixed finding")).toBeInTheDocument();
    expect(screen.getByText("1 ready to re-check")).toBeInTheDocument();
    expect(screen.getByText("1 fixed")).toBeInTheDocument();
    expect(screen.getByText("Resolved · ready to re-check")).toBeInTheDocument();
    expect(screen.getByText("Fixed")).toBeInTheDocument();
  });
});

// A11y M-03: an empty state that appears after a filter is announced only when
// it is a live region.
describe("DomainFindingsGroup empty state", () => {
  it("announces the empty state as a status", () => {
    render(
      <DomainFindingsGroup
        domain="SECURITY"
        grade={null}
        findings={[]}
        project={project}
        runBranch={null}
        openId={null}
        onToggle={() => {}}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("No findings in this domain.");
  });
});

// A11y M-08: a re-check moves the row to the "Resolved / Fixed" section, which
// is a different parent, so the row remounts. Focus follows it.
describe("DomainFindingsGroup focus after a status change", () => {
  function Harness() {
    const [status, setStatus] = useState("RESOLVED");
    return (
      <DomainFindingsGroup
        domain="SECURITY"
        grade="B"
        findings={[
          { ...makeFinding("1", "HIGH", "Rechecked finding"), status },
          makeFinding("2", "LOW", "Other finding"),
        ]}
        project={project}
        runBranch="main"
        openId="1"
        onToggle={() => {}}
        onRecheck={async () => setStatus("FIXED")}
      />
    );
  }

  it("focuses the disclosure button of a row that moves to another tier section", async () => {
    render(<Harness />);
    const before = screen.getByRole("button", { name: /rechecked finding/i });
    expect(before.closest("section")).toHaveTextContent("Active");

    const recheck = screen.getByRole("button", { name: /re-check this finding/i });
    recheck.focus();
    fireEvent.click(recheck);

    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /rechecked finding/i }).closest("section")
      ).toHaveTextContent("Resolved / Fixed")
    );
    expect(before.isConnected).toBe(false);
    expect(screen.getByRole("button", { name: /rechecked finding/i })).toHaveFocus();
  });
});
