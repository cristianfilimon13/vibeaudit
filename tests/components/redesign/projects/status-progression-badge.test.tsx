import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import {
  deriveProjectStage,
  StatusProgressionBadge,
} from "@/components/redesign/projects/status-progression-badge";

describe("deriveProjectStage", () => {
  it("derives each major stage correctly", () => {
    expect(deriveProjectStage({ repoStatus: "PENDING" })).toBe("Queued");
    expect(deriveProjectStage({ repoStatus: "CLONING" })).toBe("Cloning repo...");
    expect(deriveProjectStage({ repoStatus: "INDEXING" })).toBe("Indexing code graph...");
    expect(
      deriveProjectStage({
        repoStatus: "READY",
        promptGenerationStatus: "GENERATING",
      })
    ).toBe("Generating prompts...");
    expect(
      deriveProjectStage({
        repoStatus: "READY",
        promptGenerationStatus: "COMPLETED",
        latestRunStatus: "RUNNING",
      })
    ).toBe("Running...");
    expect(deriveProjectStage({ repoStatus: "FAILED" })).toBe("Failed");
  });

  it("an active PREPARING_INDEX run overrides repoStatus=INDEXING with 'Preparing...'", () => {
    expect(
      deriveProjectStage({
        repoStatus: "INDEXING",
        latestRunStatus: "PREPARING_INDEX",
      })
    ).toBe("Preparing...");
  });

  it("an active PREPARING_CLONE run shows 'Preparing...' regardless of repoStatus", () => {
    expect(
      deriveProjectStage({
        repoStatus: "PENDING",
        latestRunStatus: "PREPARING_CLONE",
      })
    ).toBe("Preparing...");
  });

  it("an active REFINING run shows 'Refining...'", () => {
    expect(
      deriveProjectStage({
        repoStatus: "READY",
        promptGenerationStatus: "COMPLETED",
        latestRunStatus: "REFINING",
      })
    ).toBe("Refining...");
  });

  // Nothing writes PENDING but the cancel of a prompt generation: the run is
  // over, so the project is not generating anything.
  it("prompts reset to PENDING by a canceled generation → 'Ready', not 'Generating prompts...'", () => {
    expect(
      deriveProjectStage({
        repoStatus: "READY",
        promptGenerationStatus: "PENDING",
        latestRunStatus: "CANCELED",
      })
    ).toBe("Ready");
  });

  it("no active run + repoStatus=READY → 'Ready'", () => {
    expect(
      deriveProjectStage({
        repoStatus: "READY",
        promptGenerationStatus: "COMPLETED",
        latestRunStatus: "COMPLETED",
      })
    ).toBe("Ready");
  });
});

describe("StatusProgressionBadge", () => {
  it("renders the derived label", () => {
    render(<StatusProgressionBadge repoStatus="CLONING" />);
    expect(screen.getByText("Cloning repo...")).toBeInTheDocument();
  });

  it("renders nothing for ready state", () => {
    const { container } = render(<StatusProgressionBadge repoStatus="READY" />);
    expect(container).toBeEmptyDOMElement();
  });
});
