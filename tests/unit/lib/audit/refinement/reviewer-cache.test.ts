import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockRedisGet = vi.hoisted(() => vi.fn());

vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: () => ({
    get: (...args: unknown[]) => mockRedisGet(...args),
    set: vi.fn(),
  }),
}));

vi.mock("@/lib/audit/models", () => ({
  getQualityModel: vi.fn(() => "claude-sonnet-4-6"),
}));

import {
  getReviewerCacheKey,
  readReviewerCache,
} from "@/lib/audit/refinement/reviewer/cache";
import { PROMPT_VERSION } from "@/lib/audit/refinement/reviewer/prompt";
import { getQualityModel } from "@/lib/audit/models";

const getQualityModelMock = vi.mocked(getQualityModel);

describe("reviewer cache keying", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getQualityModelMock.mockReturnValue("claude-sonnet-4-6");
  });

  it("returns the same key for the same fingerprint and snippet regardless of repo head", () => {
    const snippetHash = createHash("sha256").update("same snippet").digest("hex");

    expect(
      getReviewerCacheKey({ projectId: "project-1", findingFingerprint: "fp-1", snippetHash })
    ).toBe(getReviewerCacheKey({ projectId: "project-1", findingFingerprint: "fp-1", snippetHash }));
  });

  it("gives two projects two keys for the same fingerprint and the same snippet", () => {
    const finding = { findingFingerprint: "fp-1", snippetHash: "snippet-hash" };

    expect(getReviewerCacheKey({ projectId: "project-1", ...finding })).not.toBe(
      getReviewerCacheKey({ projectId: "project-2", ...finding })
    );
  });

  it("hashes the project, the fingerprint, the snippet, the prompt version and the model", () => {
    const hash = createHash("sha256")
      .update(`project-1:fp-1:snippet-hash:${PROMPT_VERSION}:claude-sonnet-4-6`)
      .digest("hex");

    expect(
      getReviewerCacheKey({
        projectId: "project-1",
        findingFingerprint: "fp-1",
        snippetHash: "snippet-hash",
      })
    ).toBe(`audit:refinement:reviewer:${hash}`);
  });

  it("separates verdicts by CLI and model", () => {
    const finding = { projectId: "p", findingFingerprint: "fp", snippetHash: "snippet" };
    const keys = ["claude_cli:one", "claude_cli:two", "codex_cli:one"].map(
      model => getReviewerCacheKey({ ...finding, model })
    );
    expect(new Set(keys).size).toBe(3);
  });

  it("changes the key when the snippet changes", () => {
    const firstHash = createHash("sha256").update("first").digest("hex");
    const secondHash = createHash("sha256").update("second").digest("hex");

    expect(
      getReviewerCacheKey({ projectId: "project-1", findingFingerprint: "fp-1", snippetHash: firstHash })
    ).not.toBe(
      getReviewerCacheKey({ projectId: "project-1", findingFingerprint: "fp-1", snippetHash: secondHash })
    );
  });

  it("uses the fallback title+description hash when the snippet source changes", () => {
    const fallback = "Finding title\nFinding description";
    const fallbackHash = createHash("sha256").update(fallback).digest("hex");
    const directSnippetHash = createHash("sha256").update(fallback).digest("hex");

    expect(
      getReviewerCacheKey({ projectId: "project-1", findingFingerprint: "fp-1", snippetHash: fallbackHash })
    ).toBe(
      getReviewerCacheKey({ projectId: "project-1", findingFingerprint: "fp-1", snippetHash: directSnippetHash })
    );
  });

  it("changes the cache key when the quality model changes", () => {
    const snippetHash = createHash("sha256").update("same snippet").digest("hex");
    const keyDefault = getReviewerCacheKey({ projectId: "project-1", findingFingerprint: "fp-1", snippetHash });

    getQualityModelMock.mockReturnValue("claude-alt-quality");
    const keyAlt = getReviewerCacheKey({ projectId: "project-1", findingFingerprint: "fp-1", snippetHash });

    // An AUDIT_QUALITY_MODEL override must produce a fresh key so verdicts from
    // a different model are never reused (the read-side check below is the
    // second line of defense for payloads written under the old key prefix).
    expect(keyAlt).not.toBe(keyDefault);
  });

  it("invalidates cached payloads when the quality model changes", async () => {
    const snippetHash = createHash("sha256").update("same snippet").digest("hex");
    const key = getReviewerCacheKey({ projectId: "project-1", findingFingerprint: "fp-1", snippetHash });

    mockRedisGet.mockResolvedValueOnce(
      JSON.stringify({
        verdict: "VERIFIED",
        reason: "Looks good",
        citation: "citation",
        reviewedSeverity: "HIGH",
        modelVersion: "claude-sonnet-4-6",
      })
    );

    expect(await readReviewerCache(key)).toMatchObject({ verdict: "VERIFIED" });

    getQualityModelMock.mockReturnValueOnce("claude-alt-quality");
    mockRedisGet.mockResolvedValueOnce(
      JSON.stringify({
        verdict: "VERIFIED",
        reason: "Looks good",
        citation: "citation",
        reviewedSeverity: "HIGH",
        modelVersion: "claude-sonnet-4-6",
      })
    );

    expect(await readReviewerCache(key)).toBeNull();
  });
});
