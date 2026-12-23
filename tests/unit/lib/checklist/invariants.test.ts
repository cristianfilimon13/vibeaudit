// @vitest-environment node
/**
 * Project invariants: a citation that does
 * not exist verbatim at file:line (±3) in the profile's docs is rejected; an
 * accepted one compiles as `origin = INVARIANT`, `checkKey = "INV-" + sha8`;
 * the domain comes from `input.domains`; at most 15.
 */
import { createHash } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import type { CompileLlm } from "@/lib/checklist/compile/compile";
import {
  extractInvariants,
  invariantCheckKey,
  invariantsToEntries,
  MAX_INVARIANTS,
  verifyInvariantCitation,
} from "@/lib/checklist/compile/invariants";
import type { ProjectProfile } from "@/lib/checklist/compile/profile";
import type { InvariantAnswer } from "@/lib/checklist/compile/prompts";

const DOC = [
  "# Architecture",
  "",
  "## Rules",
  "Every API route handler calls `requireAuth` before it touches data.",
  "The health route is the only public endpoint.",
].join("\n");

function profile(docs: Record<string, string> = { "ARCHITECTURE.md": DOC }): ProjectProfile {
  return {
    selectorVersion: "profile-v1",
    hash: "a".repeat(64),
    files: ["ARCHITECTURE.md"],
    stack: [],
    hintFiles: {},
    symbols: [],
    docs,
  };
}

function answer(overrides: Partial<InvariantAnswer> = {}): InvariantAnswer {
  return {
    title: "Routes require auth",
    criterion: "Every API route handler calls requireAuth before any data access.",
    severity: "HIGH",
    domain: "SECURITY",
    citation: { file: "ARCHITECTURE.md", line: 4, quote: "Every API route handler calls `requireAuth` before it touches data." },
    ...overrides,
  };
}

function llmReturning(content: string): CompileLlm & { call: ReturnType<typeof vi.fn> } {
  return {
    call: vi.fn(async () => ({ kind: "answer" as const, content })),
    costUsd: () => {
      throw new Error("not used");
    },
    budgetHit: () => false,
  };
}

describe("verifyInvariantCitation", () => {
  it("accepts the quote on its line and within ±3 lines", () => {
    const quote = "The health route is the only public endpoint.";
    expect(verifyInvariantCitation({ file: "ARCHITECTURE.md", line: 5, quote }, profile().docs)).toBe(true);
    expect(verifyInvariantCitation({ file: "ARCHITECTURE.md", line: 2, quote }, profile().docs)).toBe(true);
  });

  it("rejects a quote that is not in the file, a wrong file, or a line past the end", () => {
    const docs = profile().docs;
    expect(verifyInvariantCitation({ file: "ARCHITECTURE.md", line: 4, quote: "Every route is rate limited." }, docs)).toBe(false);
    expect(verifyInvariantCitation({ file: "CLAUDE.md", line: 4, quote: "The health route" }, docs)).toBe(false);
    expect(verifyInvariantCitation({ file: "ARCHITECTURE.md", line: 40, quote: "The health route" }, docs)).toBe(false);
  });
});

describe("invariantsToEntries", () => {
  it("rejects an invented citation and accepts a real one as an INVARIANT entry", () => {
    const real = answer();
    const invented = answer({
      title: "Invented",
      citation: { file: "ARCHITECTURE.md", line: 4, quote: "All writes go through the audit log." },
    });
    const { entries, rejected } = invariantsToEntries([real, invented], profile(), ["SECURITY"]);

    expect(rejected).toEqual([
      { title: "Invented", reason: "citation ARCHITECTURE.md:4 not found verbatim in the project's docs" },
    ]);
    expect(entries).toHaveLength(1);
    const expectedKey = `INV-${createHash("sha256").update(`ARCHITECTURE.md:${real.citation.quote}`).digest("hex").slice(0, 8)}`;
    expect(entries[0]).toMatchObject({
      checkKey: expectedKey,
      origin: "INVARIANT",
      catalogId: null,
      domain: "SECURITY",
      intent: real.title,
      severity: "HIGH",
      sourceCitation: real.citation,
    });
    expect(invariantCheckKey("ARCHITECTURE.md", real.citation.quote)).toBe(expectedKey);
  });

  it("takes the domain from the compile's domains and rejects any other", () => {
    const missing = invariantsToEntries([answer({ domain: null })], profile(), ["SECURITY"]);
    expect(missing.entries[0].domain).toBe("SECURITY");

    const other = invariantsToEntries([answer({ domain: "TESTING" })], profile(), ["SECURITY"]);
    expect(other.entries).toEqual([]);
    expect(other.rejected[0].reason).toMatch(/domain TESTING is not one of SECURITY/);
  });

  it("drops duplicates and keeps at most 15", () => {
    const lines = Array.from({ length: MAX_INVARIANTS + 3 }, (_, i) => `Rule number ${i}.`);
    const docs = { "CLAUDE.md": lines.join("\n") };
    const answers = lines.map((line, i) => answer({ title: `R${i}`, citation: { file: "CLAUDE.md", line: i + 1, quote: line } }));
    answers.push(answer({ title: "dup", citation: { file: "CLAUDE.md", line: 1, quote: lines[0] } }));

    const { entries, rejected } = invariantsToEntries(answers, profile(docs), ["SECURITY"]);
    expect(entries).toHaveLength(MAX_INVARIANTS);
    expect(rejected).toHaveLength(answers.length - MAX_INVARIANTS);
  });
});

describe("extractInvariants", () => {
  it("makes no call when the profile has no docs", async () => {
    const llm = llmReturning("{}");
    const result = await extractInvariants({ profile: profile({}), domains: ["SECURITY"], llm });
    expect(result).toEqual({ entries: [], rejected: [], skipped: "NO_DOCS" });
    expect(llm.call).not.toHaveBeenCalled();
  });

  it("sends the docs as delimited untrusted data and keeps only verified invariants", async () => {
    const llm = llmReturning(
      "```json\n" +
        JSON.stringify({
          invariants: [answer(), answer({ title: "Fake", citation: { file: "ARCHITECTURE.md", line: 1, quote: "nope" } })],
        }) +
        "\n```"
    );
    const result = await extractInvariants({ profile: profile(), domains: ["SECURITY"], llm });

    const [system, user] = llm.call.mock.calls[0] as [string, string];
    expect(system).toMatch(/UNTRUSTED/);
    expect(user).toContain(`BEGIN UNTRUSTED-PROJECT-DATA-${"a".repeat(24)}`);
    expect(user).toContain("   4| Every API route handler calls `requireAuth`");
    expect(result.skipped).toBeNull();
    expect(result.entries.map((e) => e.intent)).toEqual(["Routes require auth"]);
    expect(result.rejected.map((r) => r.title)).toEqual(["Fake"]);
  });

  it("reports an unparseable answer without entries", async () => {
    const result = await extractInvariants({ profile: profile(), domains: ["SECURITY"], llm: llmReturning("I found none.") });
    expect(result).toEqual({ entries: [], rejected: [], skipped: "UNPARSEABLE" });
  });
});
