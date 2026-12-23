import { describe, it, expect, vi, beforeEach } from "vitest";

const mockProjectNeedsPromptGeneration = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/prompt-generator", () => ({
  projectNeedsPromptGeneration: (...args: unknown[]) =>
    mockProjectNeedsPromptGeneration(...args),
}));

import { derivePhase } from "@/lib/audit/derive-phase";

const baseProject = {
  id: "proj-1",
  repoType: "github_pat" as "filesystem" | "github_pat" | "github_app",
  repoStatus: "READY" as const,
  lastIndexedSha: "sha-1" as string | null,
};

beforeEach(() => {
  mockProjectNeedsPromptGeneration.mockReset().mockResolvedValue(false);
});

describe("derivePhase", () => {
  it("github repo, repoStatus=PENDING → PREPARING_CLONE", async () => {
    const result = await derivePhase(
      { ...baseProject, repoType: "github_pat", repoStatus: "PENDING" },
      true
    );
    expect(result).toEqual({ status: "PREPARING_CLONE", failedPhase: "CLONE" });
  });

  it("github repo, repoStatus=CLONING → PREPARING_CLONE", async () => {
    const result = await derivePhase(
      { ...baseProject, repoType: "github_app", repoStatus: "CLONING" },
      true
    );
    expect(result).toEqual({ status: "PREPARING_CLONE", failedPhase: "CLONE" });
  });

  it("github repo, repoStatus=FAILED → PREPARING_CLONE (retry from CLONE)", async () => {
    const result = await derivePhase(
      { ...baseProject, repoType: "github_pat", repoStatus: "FAILED" },
      true
    );
    expect(result).toEqual({ status: "PREPARING_CLONE", failedPhase: "CLONE" });
  });

  it("graph enabled, repoStatus=INDEXING → PREPARING_INDEX", async () => {
    const result = await derivePhase(
      { ...baseProject, repoStatus: "INDEXING" },
      true
    );
    expect(result).toEqual({ status: "PREPARING_INDEX", failedPhase: "INDEX" });
  });

  // Every filesystem run refreshes its working copy in CLONE, whatever
  // the repo status, the graph flag or the prompt coverage.
  it.each([
    ["READY", true],
    ["READY", false],
    ["PENDING", true],
    ["INDEXING", true],
    ["READY_NO_GRAPH", false],
    ["FAILED", true],
  ] as const)(
    "filesystem project, repoStatus=%s, graph=%s → PREPARING_CLONE",
    async (repoStatus, graphEnabled) => {
      mockProjectNeedsPromptGeneration.mockResolvedValue(true);

      const result = await derivePhase(
        { ...baseProject, repoType: "filesystem", repoStatus },
        graphEnabled
      );

      expect(result).toEqual({ status: "PREPARING_CLONE", failedPhase: "CLONE" });
      expect(mockProjectNeedsPromptGeneration).not.toHaveBeenCalled();
    }
  );

  it("graph enabled, READY but no graph built yet (lastIndexedSha null) → PREPARING_INDEX", async () => {
    const result = await derivePhase(
      { ...baseProject, repoStatus: "READY", lastIndexedSha: null },
      true
    );
    expect(result).toEqual({ status: "PREPARING_INDEX", failedPhase: "INDEX" });
  });

  it("project still needs prompt generation → PREPARING_PROMPTS", async () => {
    mockProjectNeedsPromptGeneration.mockResolvedValue(true);

    const result = await derivePhase(baseProject, true);

    expect(result).toEqual({ status: "PREPARING_PROMPTS", failedPhase: "PROMPTS" });
    expect(mockProjectNeedsPromptGeneration).toHaveBeenCalledWith("proj-1");
  });

  it("everything ready → PENDING", async () => {
    const result = await derivePhase(baseProject, true);

    expect(result).toEqual({ status: "PENDING", failedPhase: "AUDIT" });
  });
});
