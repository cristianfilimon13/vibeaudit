import { useState } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { FindingRow, type FindingRowData } from "@/components/redesign/primitives/finding-row";

const finding: FindingRowData = {
  id: "H-01",
  severity: "HIGH",
  title: "Unsafe query",
  description: "Input reaches a raw query.",
  codeSnippet: "raw.query(input)",
  suggestion: "use parameterized query",
};

describe("FindingRow", () => {
  it.each(["ACCEPTED_RISK", "FALSE_POSITIVE"] as const)(
    "renders the date and source title of a moved %s mark",
    (status) => {
      const markMovedFrom = {
        id: "older-finding",
        title: "Earlier finding title",
        status,
        resultCreatedAt: "2026-11-25T00:00:00.000Z",
      };
      const markedFinding = { ...finding, status, markMovedFrom };
      const { rerender } = render(
        <FindingRow finding={markedFinding} expanded={false} onToggle={() => {}} />
      );

      expect(screen.getByText("25 Nov 2026", { selector: "time" })).toHaveAttribute(
        "datetime", markMovedFrom.resultCreatedAt
      );
      expect(screen.getByTitle(markMovedFrom.title)).toBeInTheDocument();

      rerender(<FindingRow finding={markedFinding} expanded onToggle={() => {}} />);
      expect(screen.getByText("Moved mark source")).toBeVisible();
      expect(screen.getByText(markMovedFrom.title, { selector: "p" })).toBeVisible();

      rerender(<FindingRow finding={{ ...markedFinding, markMovedFrom: null }} expanded onToggle={() => {}} />);
      expect(screen.queryByText(/mark moved from|moved mark source/i)).not.toBeInTheDocument();
      expect(screen.queryByText(markMovedFrom.title)).not.toBeInTheDocument();
    }
  );

  it("renders title and ID always (collapsed and expanded)", () => {
    const { rerender } = render(
      <FindingRow
        finding={{ ...finding, ref: finding.id }}
        expanded={false}
        onToggle={() => {}}
      />
    );
    expect(screen.getByText("Unsafe query")).toBeInTheDocument();
    expect(screen.getByText("H-01")).toBeInTheDocument();

    rerender(
      <FindingRow finding={{ ...finding, ref: finding.id }} expanded onToggle={() => {}} />
    );
    expect(screen.getByText("Unsafe query")).toBeInTheDocument();
  });

  it("toggles expanded state via onToggle", () => {
    const onToggle = vi.fn();
    render(<FindingRow finding={finding} expanded={false} onToggle={onToggle} />);
    fireEvent.click(screen.getByRole("button", { name: /high unsafe query/i }));
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it("reflects expanded state in aria-expanded", () => {
    const { rerender } = render(
      <FindingRow finding={finding} expanded={false} onToggle={() => {}} />
    );
    expect(screen.getByRole("button", { name: /unsafe query/i })).toHaveAttribute(
      "aria-expanded",
      "false"
    );
    rerender(<FindingRow finding={finding} expanded onToggle={() => {}} />);
    expect(screen.getByRole("button", { name: /unsafe query/i })).toHaveAttribute(
      "aria-expanded",
      "true"
    );
  });

  it("fires action callbacks with the finding ID and renders source links", () => {
    const onMarkResolved = vi.fn();
    const onSnooze = vi.fn();
    const onRecheck = vi.fn();

    render(
      <FindingRow
        finding={finding}
        expanded
        onToggle={() => {}}
        onMarkResolved={onMarkResolved}
        onSnooze={onSnooze}
        onRecheck={onRecheck}
        sourceLink={{ url: "https://example.com/source", label: "Open source" }}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: /mark resolved/i }));
    fireEvent.click(screen.getByRole("button", { name: /^snooze$/i }));
    fireEvent.click(screen.getByRole("button", { name: /re-check this finding/i }));

    expect(onMarkResolved).toHaveBeenCalledWith("H-01");
    expect(onSnooze).toHaveBeenCalledWith("H-01");
    expect(onRecheck).toHaveBeenCalledWith("H-01");
    expect(screen.getByRole("link", { name: /open source/i })).toHaveAttribute(
      "href",
      "https://example.com/source"
    );
  });

  it("keeps read-only rows free of inactive action buttons", () => {
    render(<FindingRow finding={finding} expanded onToggle={() => {}} />);

    expect(screen.queryByRole("button", { name: /mark resolved/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /re-check this finding/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^snooze$/i })).not.toBeInTheDocument();
  });

  it("shows inline loading state while re-checking", () => {
    render(
      <FindingRow
        finding={finding}
        expanded
        rechecking
        onToggle={() => {}}
        onRecheck={() => {}}
      />
    );

    const button = screen.getByRole("button", { name: /re-checking/i });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("aria-busy", "true");
    expect(screen.queryByText("Re-checking finding…")).not.toBeInTheDocument();
  });

  it("locks re-check action for fixed findings", () => {
    render(
      <FindingRow
        finding={{ ...finding, status: "FIXED" }}
        expanded
        onToggle={() => {}}
        onRecheck={() => {}}
      />
    );

    const button = screen.getByRole("button", { name: /^fixed$/i });
    expect(button).toBeDisabled();
    expect(screen.queryByRole("button", { name: /mark resolved/i })).not.toBeInTheDocument();
    expect(screen.getAllByText("Fixed").length).toBeGreaterThanOrEqual(1);
  });

  it("marks resolved findings as ready to re-check", () => {
    const onRecheck = vi.fn();
    render(
      <FindingRow
        finding={{ ...finding, status: "RESOLVED" }}
        expanded
        onToggle={() => {}}
        onMarkResolved={() => {}}
        onRecheck={onRecheck}
      />
    );

    expect(screen.getAllByText("Resolved · ready to re-check").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByRole("button", { name: /^resolved$/i })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: /re-check this finding/i }));
    expect(onRecheck).toHaveBeenCalledWith("H-01");
  });

  it.each(["ACCEPTED", "ACCEPTED_RISK", "FALSE_POSITIVE"] as const)(
    "disables re-check button for %s findings",
    (status) => {
      render(
        <FindingRow
          finding={{ ...finding, status }}
          expanded
          onToggle={() => {}}
          onRecheck={() => {}}
        />
      );

      const button = screen.getByRole("button", { name: /re-check this finding/i });
      expect(button).toBeDisabled();
    }
  );

  it("renders default meta values when context fields are missing", () => {
    render(<FindingRow finding={finding} expanded onToggle={() => {}} />);
    // "Current run" now appears in both Context (First seen) and History sections
    expect(screen.getAllByText("Current run").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("1 consecutive runs")).toBeInTheDocument();
    expect(screen.getByText("Medium")).toBeInTheDocument();
    expect(screen.getByText("+0 pts when resolved")).toBeInTheDocument();
    expect(screen.getByText("N/A")).toBeInTheDocument();
  });

  it("renders provided history items", () => {
    render(
      <FindingRow
        finding={{
          ...finding,
          history: [
            { run: "Run #1", status: "Detected" },
            { run: "Run #2", status: "Fixed" },
          ],
        }}
        expanded
        onToggle={() => {}}
      />
    );
    expect(screen.getByText("Run #1")).toBeInTheDocument();
    expect(screen.getByText("Detected")).toBeInTheDocument();
    expect(screen.getByText("Fixed")).toBeInTheDocument();
  });

  describe("empty code blocks", () => {
    it("hides the Current code block entirely when no snippet is provided", () => {
      render(
        <FindingRow
          finding={{ ...finding, codeSnippet: null }}
          expanded
          onToggle={() => {}}
        />
      );
      expect(screen.queryByText("Current code")).not.toBeInTheDocument();
      expect(screen.queryByText(/No snippet provided/i)).not.toBeInTheDocument();
      // Suggested fix is still present.
      expect(screen.getByText("Suggested fix")).toBeInTheDocument();
    });

    it("hides the Current code block when the snippet is blank whitespace", () => {
      render(
        <FindingRow
          finding={{ ...finding, codeSnippet: "   \n  " }}
          expanded
          onToggle={() => {}}
        />
      );
      expect(screen.queryByText("Current code")).not.toBeInTheDocument();
    });

    it("hides the Suggested fix block when no suggestion is provided", () => {
      render(
        <FindingRow
          finding={{ ...finding, suggestion: null }}
          expanded
          onToggle={() => {}}
        />
      );
      expect(screen.queryByText("Suggested fix")).not.toBeInTheDocument();
    });

    it("renders both blocks when snippet and suggestion are present", () => {
      render(<FindingRow finding={finding} expanded onToggle={() => {}} />);
      expect(screen.getByText("Current code")).toBeInTheDocument();
      expect(screen.getByText("Suggested fix")).toBeInTheDocument();
    });
  });

  describe("re-check evidence & honest note", () => {
    const evidence = { file: "src/app/api/runs/route.ts", line: 42, quote: "if (!isAllowedHost(host)) return forbidden()" };

    it("shows the evidence block for a FIXED finding that carries evidence", () => {
      render(
        <FindingRow
          finding={{ ...finding, status: "FIXED", recheckEvidence: evidence }}
          expanded
          onToggle={() => {}}
        />
      );
      expect(screen.getByText("Verified — evidence")).toBeInTheDocument();
      expect(screen.getByText(/src\/app\/api\/runs\/route\.ts:42/)).toBeInTheDocument();
      expect(screen.getByText(/isAllowedHost\(host\)/)).toBeInTheDocument();
    });

    it("shows the honest cross-file note for STILL_PRESENT / PARTIALLY_FIXED findings", () => {
      render(
        <FindingRow
          finding={{ ...finding, status: "OPEN", recheckNote: true }}
          expanded
          onToggle={() => {}}
          onRecheck={() => {}}
        />
      );
      expect(screen.getByText(/re-run the full audit for this domain/i)).toBeInTheDocument();
    });

    it("does NOT show the honest note on a FIXED finding", () => {
      render(
        <FindingRow
          finding={{ ...finding, status: "FIXED", recheckEvidence: evidence, recheckNote: false }}
          expanded
          onToggle={() => {}}
        />
      );
      expect(screen.queryByText(/re-run the full audit for this domain/i)).not.toBeInTheDocument();
    });

    it("says that the re-check failed, with the cause, and gives no verdict", () => {
      render(
        <FindingRow
          finding={{
            ...finding,
            status: "RESOLVED",
            recheckFailed: true,
            recheckReasoning: "Automated re-verification failed. Cause: no result after 6 turn(s)",
          }}
          expanded
          onToggle={() => {}}
        />
      );
      expect(screen.getByText("Re-check failed")).toBeInTheDocument();
      expect(screen.getByText(/no result after 6 turn\(s\)/)).toBeInTheDocument();
      expect(screen.getByText(/the finding keeps its status/i)).toBeInTheDocument();
      expect(screen.queryByText("Re-check verdict")).not.toBeInTheDocument();
      expect(screen.queryByText(/re-run the full audit for this domain/i)).not.toBeInTheDocument();
    });

    it("renders neither block when there is no recheck data", () => {
      render(<FindingRow finding={finding} expanded onToggle={() => {}} />);
      expect(screen.queryByText("Verified — evidence")).not.toBeInTheDocument();
      expect(screen.queryByText(/re-run the full audit for this domain/i)).not.toBeInTheDocument();
    });
  });

  describe("tier presentation", () => {
    // The tier dims the title colour, not the row opacity.
    it("dims rows in the resolved tier (fixed)", () => {
      render(
        <FindingRow finding={{ ...finding, status: "FIXED" }} expanded onToggle={() => {}} />
      );
      expect(screen.getByText("Unsafe query")).toHaveClass("text-ink-600", "dark:text-muted-foreground");
    });

    it("dims rows in the accepted-risk tier", () => {
      render(
        <FindingRow
          finding={{ ...finding, status: "ACCEPTED_RISK" }}
          expanded
          onToggle={() => {}}
        />
      );
      expect(screen.getByText("Unsafe query")).toHaveClass("text-ink-600", "dark:text-muted-foreground");
    });

    it("does not dim active rows", () => {
      render(<FindingRow finding={finding} expanded onToggle={() => {}} />);
      expect(screen.getByText("Unsafe query")).not.toHaveClass("text-ink-600");
    });

    it("shows the New tier badge for findings introduced this run", () => {
      render(
        <FindingRow
          finding={{ ...finding, lineageStatus: "NEW" }}
          expanded
          onToggle={() => {}}
        />
      );
      expect(screen.getByText("✨ New")).toBeInTheDocument();
    });

    it("renders the lineage age badge from firstSeenAt and occurrenceCount", () => {
      render(
        <FindingRow
          finding={{
            ...finding,
            firstSeenAt: "2026-05-22T12:00:00.000Z",
            occurrenceCount: 3,
          }}
          expanded
          onToggle={() => {}}
        />
      );
      expect(screen.getByText(/in 3 audits/)).toBeInTheDocument();
    });
  });
});

// The row header is one real button named by what it
// shows, the collapsed details are out of reach, and a dimmed row keeps its
// text contrast. The dimmed title is ink-600 in light mode: 6.77:1 on the open
// header's ink-50. The muted foreground was 4.35:1 there, below 4.5:1.
describe("FindingRow accessibility", () => {
  const sourceLink = { url: "https://github.com/acme/app/blob/main/src/db.ts", label: "Open source" };

  function header() {
    return screen.getByRole("button", { name: /unsafe query/i });
  }

  it("names the header button by its visible text, without the internal id", () => {
    render(
      <FindingRow
        finding={{ ...finding, id: "cm9internalid", ref: "H-01", filePath: "src/db.ts" }}
        expanded={false}
        onToggle={() => {}}
      />
    );
    expect(header().tagName).toBe("BUTTON");
    expect(header()).not.toHaveAttribute("aria-label");
    expect(header()).toHaveAccessibleName("high H-01 Unsafe query src/db.ts View fix");
    expect(header()).not.toHaveAccessibleName(/cm9internalid/);
  });

  it("nests no interactive element inside the header button", () => {
    render(<FindingRow finding={finding} expanded={false} onToggle={() => {}} />);
    expect(header().querySelector("button, a, [role='button'], [tabindex]")).toBeNull();
  });

  it("keeps the collapsed details out of the tab order and the accessibility tree", () => {
    render(
      <FindingRow
        finding={{ ...finding, status: "OPEN" }}
        expanded={false}
        onToggle={() => {}}
        onMarkResolved={() => {}}
        sourceLink={sourceLink}
      />
    );
    expect(screen.queryByRole("button", { name: /mark resolved/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /open source/i })).not.toBeInTheDocument();
    const details = document.getElementById(header().getAttribute("aria-controls") ?? "");
    expect(details).not.toBeNull();
    expect(details).toHaveAttribute("inert");
  });

  it("opens the details it controls when expanded", () => {
    render(
      <FindingRow
        finding={{ ...finding, status: "OPEN" }}
        expanded
        onToggle={() => {}}
        onMarkResolved={() => {}}
        sourceLink={sourceLink}
      />
    );
    const details = document.getElementById(header().getAttribute("aria-controls") ?? "");
    expect(details).not.toHaveAttribute("inert");
    expect(screen.getByRole("button", { name: /mark resolved/i })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /open source/i })).toBeInTheDocument();
  });

  it.each(["ACCEPTED_RISK", "FIXED"])(
    "dims a %s row by colour, without lowering the opacity of its content",
    (status) => {
      render(<FindingRow finding={{ ...finding, status }} expanded onToggle={() => {}} />);
      const title = screen.getByText("Unsafe query");
      const description = screen.getByText("Input reaches a raw query.");
      for (const node of [title, description]) {
        for (let el: HTMLElement | null = node; el; el = el.parentElement) {
          expect(el.className).not.toMatch(/(^|\s)opacity-/);
        }
      }
      expect(title).toHaveClass("text-ink-600", "dark:text-muted-foreground");
    }
  );
});

// A status change disables or removes the action
// the user pressed. Focus must land on the row's own disclosure button.
describe("FindingRow focus after a status change", () => {
  // The row cannot change its own status: the harness plays the page that
  // re-renders it once the PATCH has landed.
  function Harness({ initialStatus = "OPEN" }: { initialStatus?: string }) {
    const [status, setStatus] = useState(initialStatus);
    return (
      <FindingRow
        finding={{ ...finding, status }}
        expanded
        onToggle={() => {}}
        onMarkResolved={() => setStatus("RESOLVED")}
        onAcceptRisk={() => setStatus("ACCEPTED_RISK")}
        onSnooze={() => {}}
        onRecheck={async () => setStatus("FIXED")}
      />
    );
  }

  function toggle() {
    return screen.getByRole("button", { name: /unsafe query/i });
  }

  function press(name: RegExp) {
    const button = screen.getByRole("button", { name });
    button.focus();
    fireEvent.click(button);
  }

  it("focuses the disclosure button after Mark resolved disables the action", () => {
    render(<Harness />);
    press(/^mark resolved$/i);
    expect(screen.getByRole("button", { name: /^resolved$/i })).toBeDisabled();
    expect(toggle()).toHaveFocus();
  });

  it("focuses the disclosure button after Accept risk removes the action", () => {
    render(<Harness />);
    press(/^accept risk$/i);
    expect(screen.queryByRole("button", { name: /^accept risk$/i })).not.toBeInTheDocument();
    expect(toggle()).toHaveFocus();
  });

  it("focuses the disclosure button after a re-check locks the finding as fixed", async () => {
    render(<Harness initialStatus="RESOLVED" />);
    press(/re-check this finding/i);
    await waitFor(() => expect(screen.getByRole("button", { name: /^fixed$/i })).toBeDisabled());
    expect(toggle()).toHaveFocus();
  });

  it("leaves focus alone for Snooze, which changes no status", () => {
    render(<Harness />);
    const snooze = screen.getByRole("button", { name: /^snooze$/i });
    snooze.focus();
    fireEvent.click(snooze);
    expect(snooze).toHaveFocus();
  });

  it("does not steal focus on the first render", () => {
    render(<Harness />);
    expect(toggle()).not.toHaveFocus();
  });

  it("does not steal focus when the status changes without a user action", () => {
    const { rerender } = render(
      <FindingRow finding={finding} expanded onToggle={() => {}} onMarkResolved={() => {}} />
    );
    rerender(
      <FindingRow
        finding={{ ...finding, status: "RESOLVED" }}
        expanded
        onToggle={() => {}}
        onMarkResolved={() => {}}
      />
    );
    expect(toggle()).not.toHaveFocus();
  });
});
