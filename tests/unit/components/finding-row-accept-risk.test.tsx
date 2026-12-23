import { render, screen, fireEvent } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import {
  FindingRow,
  type FindingRowData,
} from "@/components/redesign/primitives/finding-row";

function makeFinding(overrides: Partial<FindingRowData> = {}): FindingRowData {
  return {
    id: "f1",
    ref: "M-05",
    severity: "MEDIUM",
    status: "OPEN",
    title: "Missing rate limiting",
    description: "No rate limit on the credentials endpoint",
    filePath: "src/app/api/auth/route.ts",
    codeSnippet: null,
    suggestion: null,
    ...overrides,
  };
}

describe("FindingRow — Accept risk action", () => {
  it("shows the Accept risk button on an OPEN finding and calls onAcceptRisk", () => {
    const onAcceptRisk = vi.fn();
    render(
      <FindingRow
        finding={makeFinding({ status: "OPEN" })}
        expanded
        onToggle={() => {}}
        onAcceptRisk={onAcceptRisk}
      />
    );

    const button = screen.getByRole("button", { name: /accept risk/i });
    fireEvent.click(button);
    expect(onAcceptRisk).toHaveBeenCalledWith("f1");
  });

  it("does not show the Accept risk button on a FIXED finding", () => {
    render(
      <FindingRow
        finding={makeFinding({ status: "FIXED" })}
        expanded
        onToggle={() => {}}
        onAcceptRisk={() => {}}
      />
    );

    expect(
      screen.queryByRole("button", { name: /accept risk/i })
    ).not.toBeInTheDocument();
  });

  it("does not show the Accept risk button on a RESOLVED finding", () => {
    render(
      <FindingRow
        finding={makeFinding({ status: "RESOLVED" })}
        expanded
        onToggle={() => {}}
        onAcceptRisk={() => {}}
      />
    );

    expect(
      screen.queryByRole("button", { name: /accept risk/i })
    ).not.toBeInTheDocument();
  });

  it("does not render the button when no onAcceptRisk handler is provided", () => {
    render(
      <FindingRow
        finding={makeFinding({ status: "OPEN" })}
        expanded
        onToggle={() => {}}
      />
    );

    expect(
      screen.queryByRole("button", { name: /accept risk/i })
    ).not.toBeInTheDocument();
  });
});
