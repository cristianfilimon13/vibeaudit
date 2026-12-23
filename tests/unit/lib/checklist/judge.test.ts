// @vitest-environment node
/**
 * The judge session with
 * `sendQualityPrompt` mocked and `JudgedAnswer` held in an in-memory store:
 * single vote, double vote agreement / disagreement, fake citation, call
 * error, budget, cache hits, `cacheDisabled`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  sendQualityPrompt: vi.fn(),
  estimateCost: vi.fn(),
  warn: vi.fn(),
  rows: new Map<string, { id: string; cacheKey: string; answer: unknown; model: string; useCount: number; lastUsedAt: Date }>(),
  findUnique: vi.fn(),
  update: vi.fn(),
  upsert: vi.fn(),
}));

vi.mock("@/lib/audit/quality-llm", () => ({
  sendQualityPrompt: (...args: unknown[]) => mocks.sendQualityPrompt(...args),
}));

vi.mock("@/lib/audit/models", () => ({
  getQualityModel: () => "claude-sonnet-4-6",
}));

vi.mock("@/lib/usage/pricing", async () => {
  const { Prisma } = await import("@/generated/prisma");
  return {
    estimateCost: (...args: unknown[]) => new Prisma.Decimal(mocks.estimateCost(...args) as number),
  };
});

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: mocks.warn, error: vi.fn(), debug: vi.fn() },
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    judgedAnswer: {
      findUnique: mocks.findUnique,
      update: mocks.update,
      upsert: mocks.upsert,
    },
  },
}));

import type { FindingSeverity } from "@/generated/prisma";
import { computeJudgeCacheKey } from "@/lib/checklist/judge/cache";
import { hashElementContent, type JudgeElement } from "@/lib/checklist/judge/elements";
import {
  createJudgeSession,
  parseJudgeResponse,
  type JudgeContext,
  type JudgeItemInput,
} from "@/lib/checklist/judge/judge";
import { hashJudgeElementHeader, renderJudgeElementHeader } from "@/lib/checklist/judge/prompts";

const CONTENT = [
  "export async function GET(req: Request) {",
  "  const session = await getAuthSession();",
  "  return success(await prisma.project.findMany());",
  "}",
].join("\n");

function element(key: string, content = `${CONTENT}\n// element ${key}`): JudgeElement {
  return {
    elementKey: key,
    filePath: `src/app/api/${key}/route.ts`,
    lineNumber: 1,
    startLine: 1,
    endLine: content.split("\n").length,
    content,
    contentHash: hashElementContent(content),
  };
}

function item(severity: FindingSeverity, elements: JudgeElement[]): JudgeItemInput {
  return {
    checkKey: "SEC-AUTHZ-01",
    itemContentHash: "item-hash-1",
    severity,
    criterion: "Every API handler checks the session.",
    question: "Does this handler call getAuthSession before reading data?",
    elements,
  };
}

function ctx(overrides: Partial<JudgeContext> = {}): JudgeContext {
  return {
    projectId: "project-a",
    engine: "claude_api",
    repoPath: "/tmp/repo",
    budgetUsd: 10,
    cacheDisabled: false,
    ...overrides,
  };
}

function reply(verdict: string, citation = "const session = await getAuthSession();", extra: Record<string, unknown> = {}) {
  return {
    response: {
      content: JSON.stringify({ verdict, reason: `said ${verdict}`, citation, observations: [], ...extra }),
      model: "claude-sonnet-4-6",
      inputTokens: 1000,
      outputTokens: 100,
    },
    viaCli: false,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.rows.clear();
  mocks.estimateCost.mockReturnValue(0.001);
  mocks.findUnique.mockImplementation(async ({ where }: { where: { cacheKey: string } }) => {
    const row = mocks.rows.get(where.cacheKey);
    return row ? { id: row.id, answer: row.answer } : null;
  });
  mocks.update.mockImplementation(async ({ where }: { where: { id: string } }) => {
    for (const row of mocks.rows.values()) {
      if (row.id === where.id) {
        row.useCount += 1;
        row.lastUsedAt = new Date();
      }
    }
  });
  mocks.upsert.mockImplementation(
    async ({ where, create }: { where: { cacheKey: string }; create: { answer: unknown; model: string } }) => {
      if (!mocks.rows.has(where.cacheKey)) {
        mocks.rows.set(where.cacheKey, {
          id: `row-${mocks.rows.size + 1}`,
          cacheKey: where.cacheKey,
          answer: create.answer,
          model: create.model,
          useCount: 1,
          lastUsedAt: new Date(),
        });
      }
    },
  );
});

describe("single vote (MEDIUM / LOW / INFO)", () => {
  it("returns the judge's verdict with one call and no double-vote verification", async () => {
    mocks.sendQualityPrompt.mockResolvedValueOnce(reply("PASS"));
    const session = createJudgeSession(ctx());

    const result = await session.judgeItem(item("MEDIUM", [element("a")]));

    expect(result.elements).toEqual([
      expect.objectContaining({ elementKey: "a", status: "PASS", reason: null, verified: false }),
    ]);
    expect(result.elements[0].answers).toHaveLength(1);
    expect(session.stats()).toMatchObject({ calls: 1, cacheHits: 0, budgetExceeded: false });
  });

  it("routes through sendQualityPrompt with the judge timeouts, key config and no CLI tools", async () => {
    mocks.sendQualityPrompt.mockResolvedValueOnce(reply("FAIL"));
    const session = createJudgeSession(
      ctx({ keyConfig: { keySource: "byok", apiKey: "user-key" }, repoPath: "/tmp/clone" }),
    );

    await session.judgeItem(item("LOW", [element("a")]));

    expect(mocks.sendQualityPrompt).toHaveBeenCalledWith(expect.any(String), expect.any(String), {
      apiModel: "claude-sonnet-4-6",
      model: undefined,
      repoPath: "/tmp/clone",
      engine: "claude_api",
      apiTimeoutMs: 30_000,
      cliTimeoutMs: 180_000,
      cliTools: [],
      keySource: "byok",
      apiKey: "user-key",
    });
  });

  it("puts the element content between delimiters and marks it untrusted", async () => {
    mocks.sendQualityPrompt.mockResolvedValueOnce(reply("PASS"));
    const el = element("a");
    await createJudgeSession(ctx()).judgeItem(item("INFO", [el]));

    const [system, user] = mocks.sendQualityPrompt.mock.calls[0] as [string, string];
    expect(system).toMatch(/UNTRUSTED/);
    const delimiter = `UNTRUSTED-ELEMENT-${el.contentHash.slice(0, 24)}`;
    expect(user).toContain(`BEGIN ${delimiter}\n${el.content}\nEND ${delimiter}`);
  });

  it("renders the same header in the prompt that it hashes for the key", async () => {
    const el = { ...element("a"), lineNumber: 122, startLine: 120, endLine: 124 };
    const input = item("MEDIUM", [el]);
    mocks.sendQualityPrompt.mockResolvedValueOnce(reply("PASS"));
    await createJudgeSession(ctx()).judgeItem(input);

    const header = renderJudgeElementHeader({
      checkKey: input.checkKey, criterion: input.criterion, filePath: el.filePath, lineNumber: el.lineNumber,
      startLine: el.startLine,
    });
    const [system, user] = mocks.sendQualityPrompt.mock.calls[0] as [string, string];
    expect(system).toContain("startLine");
    expect(JSON.parse(header).element).toMatchObject({ lineNumber: 122, startLine: 120 });
    expect(user).toContain(header);
    expect(user).toContain(input.question);
    const headerHash = hashJudgeElementHeader(header);
    expect(headerHash).toMatch(/^[0-9a-f]{64}$/);
    const key = computeJudgeCacheKey({
      projectId: ctx().projectId, headerHash, elementContentHash: el.contentHash,
      itemContentHash: input.itemContentHash, model: "claude-sonnet-4-6", voteKind: "judge",
    });
    expect(mocks.rows.has(key)).toBe(true);
  });

  it("maps the judge's own CANNOT_EVALUATE to CANNOT_EVALUATE, never PASS", async () => {
    mocks.sendQualityPrompt.mockResolvedValueOnce(reply("CANNOT_EVALUATE", ""));
    const result = await createJudgeSession(ctx()).judgeItem(item("MEDIUM", [element("a")]));
    expect(result.elements[0]).toMatchObject({ status: "CANNOT_EVALUATE", reason: "JUDGE_UNPARSEABLE" });
  });
});

describe("double vote (CRITICAL / HIGH)", () => {
  it("FAIL only when both votes say FAIL, and marks it verified", async () => {
    mocks.sendQualityPrompt.mockResolvedValueOnce(reply("FAIL")).mockResolvedValueOnce(reply("FAIL"));
    const session = createJudgeSession(ctx());

    const result = await session.judgeItem(item("CRITICAL", [element("a")]));

    expect(result.elements[0]).toMatchObject({ status: "FAIL", reason: null, verified: true });
    expect(result.elements[0].answers).toHaveLength(2);
    expect(session.stats().calls).toBe(2);
    const systems = mocks.sendQualityPrompt.mock.calls.map((c) => c[0] as string);
    expect(systems[0]).not.toEqual(systems[1]);
    expect(systems[1]).toMatch(/adversarial/);
  });

  it("PASS when both votes say PASS", async () => {
    mocks.sendQualityPrompt.mockResolvedValueOnce(reply("PASS")).mockResolvedValueOnce(reply("PASS"));
    const result = await createJudgeSession(ctx()).judgeItem(item("HIGH", [element("a")]));
    expect(result.elements[0]).toMatchObject({ status: "PASS", reason: null });
  });

  it("disagreement on a CRITICAL item is CANNOT_EVALUATE / JUDGE_DISAGREEMENT", async () => {
    mocks.sendQualityPrompt.mockResolvedValueOnce(reply("FAIL")).mockResolvedValueOnce(reply("PASS"));
    const result = await createJudgeSession(ctx()).judgeItem(item("CRITICAL", [element("a")]));
    expect(result.elements[0]).toMatchObject({
      status: "CANNOT_EVALUATE",
      reason: "JUDGE_DISAGREEMENT",
      verified: false,
    });
    expect(result.elements[0].answers.map((a) => a.verdict)).toEqual(["FAIL", "PASS"]);
  });
});

describe("unusable answers", () => {
  it("a citation that is not in the content is JUDGE_UNPARSEABLE", async () => {
    mocks.sendQualityPrompt.mockResolvedValueOnce(reply("FAIL", "db.query(`DROP TABLE users`)"));
    const result = await createJudgeSession(ctx()).judgeItem(item("MEDIUM", [element("a")]));
    expect(result.elements[0]).toMatchObject({ status: "CANNOT_EVALUATE", reason: "JUDGE_UNPARSEABLE" });
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it("invalid JSON or an unknown verdict is unparseable", () => {
    expect(parseJudgeResponse("not json", CONTENT)).toBeNull();
    expect(parseJudgeResponse(JSON.stringify({ verdict: "MAYBE", citation: "}" }), CONTENT)).toBeNull();
    expect(parseJudgeResponse(JSON.stringify({ verdict: "PASS", citation: "" }), CONTENT)).toBeNull();
    expect(
      parseJudgeResponse(
        "```json\n" + JSON.stringify({ verdict: "pass", reason: "ok", citation: "getAuthSession()" }) + "\n```",
        CONTENT,
      ),
    ).toMatchObject({ verdict: "PASS", citation: "getAuthSession()" });
  });

  it("a failed call is JUDGE_ERROR and is logged", async () => {
    mocks.sendQualityPrompt.mockRejectedValueOnce(new Error("CLI timed out"));
    const session = createJudgeSession(ctx());
    const result = await session.judgeItem(item("CRITICAL", [element("a")]));

    expect(result.elements[0]).toMatchObject({ status: "CANNOT_EVALUATE", reason: "JUDGE_ERROR" });
    expect(mocks.warn).toHaveBeenCalledWith(
      "[ChecklistJudge] judge call failed",
      expect.objectContaining({ error: "CLI timed out", voteKind: "judge" }),
    );
    expect(session.stats().calls).toBe(1);
  });

  it("an element whose file was unreadable is FILE_SKIPPED without a call", async () => {
    const result = await createJudgeSession(ctx()).judgeItem(item("MEDIUM", [element("a", "")]));
    expect(result.elements[0]).toMatchObject({ status: "CANNOT_EVALUATE", reason: "FILE_SKIPPED" });
    expect(mocks.sendQualityPrompt).not.toHaveBeenCalled();
  });
});

describe("budget", () => {
  it("past the budget the remaining elements are BUDGET_EXCEEDED, never PASS", async () => {
    mocks.estimateCost.mockReturnValue(0.01);
    mocks.sendQualityPrompt.mockResolvedValue(reply("PASS"));
    const session = createJudgeSession(ctx({ budgetUsd: 0.015 }));

    const result = await session.judgeItem(item("MEDIUM", [element("a"), element("b"), element("c")]));

    expect(result.elements.map((e) => [e.elementKey, e.status, e.reason])).toEqual([
      ["a", "PASS", null],
      ["b", "CANNOT_EVALUATE", "BUDGET_EXCEEDED"],
      ["c", "CANNOT_EVALUATE", "BUDGET_EXCEEDED"],
    ]);
    expect(mocks.sendQualityPrompt).toHaveBeenCalledTimes(1);
    expect(session.stats().budgetExceeded).toBe(true);
  });

  it("a double vote cut by the budget after the first vote is BUDGET_EXCEEDED, not PASS", async () => {
    mocks.estimateCost.mockReturnValue(0.01);
    mocks.sendQualityPrompt.mockResolvedValue(reply("PASS"));
    const session = createJudgeSession(ctx({ budgetUsd: 0.015 }));

    const result = await session.judgeItem(item("CRITICAL", [element("a")]));

    expect(result.elements[0]).toMatchObject({ status: "CANNOT_EVALUATE", reason: "BUDGET_EXCEEDED" });
    expect(mocks.sendQualityPrompt).toHaveBeenCalledTimes(1);
  });

  it("a CLI engine costs the platform nothing and is not gated by the budget", async () => {
    mocks.sendQualityPrompt.mockResolvedValue({ ...reply("FAIL"), viaCli: true });
    const session = createJudgeSession(ctx({ engine: "claude_cli", model: "opus", budgetUsd: 0 }));

    const result = await session.judgeItem(item("MEDIUM", [element("a")]));

    expect(result.elements[0].status).toBe("FAIL");
    expect(session.stats()).toMatchObject({ costUsd: 0, budgetExceeded: false });
    expect([...mocks.rows.values()][0].model).toBe("claude_cli:opus");
  });

  it("stats().costUsd sums the priced calls on the managed API path", async () => {
    mocks.sendQualityPrompt.mockResolvedValue(reply("PASS"));
    const session = createJudgeSession(ctx());
    await session.judgeItem(item("MEDIUM", [element("a"), element("b")]));
    expect(session.stats().costUsd).toBeCloseTo(0.002, 6);
  });
});

describe("cache", () => {
  it("keeps the same element and item in different projects under different keys", async () => {
    mocks.sendQualityPrompt.mockResolvedValueOnce(reply("FAIL")).mockResolvedValueOnce(reply("PASS"));
    const input = item("MEDIUM", [element("a")]);
    await createJudgeSession(ctx()).judgeItem(input);
    const second = await createJudgeSession(ctx({ projectId: "project-b" })).judgeItem(input);

    expect(mocks.rows.size).toBe(2);
    expect(second.elements[0].status).toBe("PASS");
  });

  it.each([
    { field: "filePath", change: { elements: [{ ...element("a"), filePath: "src/other.ts" }] } },
    { field: "lineNumber", change: { elements: [{ ...element("a"), lineNumber: 2 }] } },
    { field: "checkKey", change: { checkKey: "SEC-AUTHZ-02" } },
    { field: "criterion", change: { criterion: "Only admins can read this data." } },
  ])("a different $field changes the key even when both content hashes match", async ({ change }) => {
    mocks.sendQualityPrompt.mockResolvedValue(reply("PASS"));
    const input = item("MEDIUM", [element("a")]);
    const session = createJudgeSession(ctx());
    await session.judgeItem(input);
    await session.judgeItem({ ...input, ...change });

    expect(mocks.rows.size).toBe(2);
    expect(session.stats()).toMatchObject({ calls: 2, cacheHits: 0 });
  });

  it("a second session on the same input makes 0 calls and bumps useCount", async () => {
    mocks.sendQualityPrompt.mockResolvedValue(reply("FAIL"));
    await createJudgeSession(ctx()).judgeItem(item("HIGH", [element("a")]));
    expect(mocks.sendQualityPrompt).toHaveBeenCalledTimes(2);

    const second = createJudgeSession(ctx());
    const result = await second.judgeItem(item("HIGH", [element("a")]));

    expect(mocks.sendQualityPrompt).toHaveBeenCalledTimes(2);
    expect(result.elements[0]).toMatchObject({ status: "FAIL", verified: true });
    expect(second.stats()).toMatchObject({ calls: 0, cacheHits: 2, costUsd: 0 });
    expect([...mocks.rows.values()].map((r) => r.useCount)).toEqual([2, 2]);
  });

  it("with cacheDisabled the session neither reads nor writes JudgedAnswer", async () => {
    mocks.sendQualityPrompt.mockResolvedValue(reply("PASS"));
    await createJudgeSession(ctx({ cacheDisabled: true })).judgeItem(item("HIGH", [element("a")]));
    await createJudgeSession(ctx({ cacheDisabled: true })).judgeItem(item("HIGH", [element("a")]));

    expect(mocks.findUnique).not.toHaveBeenCalled();
    expect(mocks.upsert).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.rows.size).toBe(0);
    expect(mocks.sendQualityPrompt).toHaveBeenCalledTimes(4);
  });

  it("a different model or item hash is a different key", async () => {
    mocks.sendQualityPrompt.mockResolvedValue(reply("PASS"));
    await createJudgeSession(ctx()).judgeItem(item("MEDIUM", [element("a")]));
    await createJudgeSession(ctx({ engine: "codex_cli" })).judgeItem(item("MEDIUM", [element("a")]));
    await createJudgeSession(ctx()).judgeItem({ ...item("MEDIUM", [element("a")]), itemContentHash: "item-hash-2" });
    expect(mocks.sendQualityPrompt).toHaveBeenCalledTimes(3);
    expect(mocks.rows.size).toBe(3);
  });
});

describe("observations and elements", () => {
  it("removes B's location from A's answer before aggregating the two observations", async () => {
    const a = element("a");
    const b = element("b");
    const text = { title: "No filter", description: "Reads all projects.", severityHint: "LOW" };
    const observation = { ...text, filePath: b.filePath, lineNumber: 3 };
    mocks.sendQualityPrompt.mockResolvedValue(reply("PASS", undefined, { observations: [observation] }));

    const result = await createJudgeSession(ctx()).judgeItem(item("MEDIUM", [a, b]));

    expect(mocks.sendQualityPrompt).toHaveBeenCalledTimes(2);
    expect(result.elements[0].answers[0].observations).toEqual([text]);
    expect(result.observations).toEqual([text, observation]);
  });

  it("keeps only exact paths paired with lines inside the inclusive slice, even without the cache", async () => {
    const el = { ...element("a"), lineNumber: 22, startLine: 20, endLine: 24 };
    const observations = [
      { filePath: el.filePath, lineNumber: 20 },
      { filePath: el.filePath, lineNumber: 24 },
      { filePath: el.filePath, lineNumber: 19 },
      { filePath: el.filePath, lineNumber: 25 },
      { filePath: ` ${el.filePath}`, lineNumber: 22 },
      { filePath: el.filePath },
      { lineNumber: 22 },
    ].map((location, i) => ({ title: `Observation ${i}`, description: "Detail", ...location }));
    mocks.sendQualityPrompt.mockResolvedValueOnce(reply("FAIL", undefined, { observations }));

    const result = await createJudgeSession(ctx({ cacheDisabled: true })).judgeItem(item("LOW", [el]));

    expect(result.observations).toEqual([
      ...observations.slice(0, 2),
      ...observations.slice(2).map(({ title, description }) => ({ title, description })),
    ]);
  });

  it("redacts a verified file path before caching and preserves the masked location on a cache hit", async () => {
    const el = { ...element("a"), filePath: "src/sk-test1234567890123456/file.ts" };
    const observation = { title: "No filter", description: "Reads all projects.", filePath: el.filePath, lineNumber: 3 };
    mocks.sendQualityPrompt.mockResolvedValueOnce(reply("PASS", undefined, { observations: [observation] }));
    const input = item("MEDIUM", [el]);
    const first = await createJudgeSession(ctx()).judgeItem(input);
    const second = await createJudgeSession(ctx()).judgeItem(input);

    expect(first.observations).toEqual([{ ...observation, filePath: "src/sk-***REDACTED***/file.ts" }]);
    expect(second.observations).toEqual(first.observations);
    expect(mocks.sendQualityPrompt).toHaveBeenCalledTimes(1);
    expect(JSON.stringify([...mocks.rows.values()])).not.toContain(el.filePath);
  });

  it("rechecks the element's range on a cache hit", async () => {
    const el = { ...element("a"), lineNumber: 22, startLine: 20, endLine: 24 };
    const text = { title: "No filter", description: "Reads all projects." };
    const observation = { ...text, filePath: el.filePath, lineNumber: 24 };
    mocks.sendQualityPrompt.mockResolvedValueOnce(reply("PASS", undefined, { observations: [observation] }));
    const session = createJudgeSession(ctx());
    await session.judgeItem(item("MEDIUM", [el]));
    const result = await session.judgeItem(item("MEDIUM", [{ ...el, endLine: 23 }]));

    expect(session.stats().cacheHits).toBe(1);
    expect(result.observations).toEqual([text]);
  });

  it("misses the cache when identical text at the same target starts on a different line", async () => {
    const el = { ...element("a"), lineNumber: 22, startLine: 20, endLine: 24 };
    mocks.sendQualityPrompt.mockResolvedValue(reply("PASS"));
    const session = createJudgeSession(ctx());
    await session.judgeItem(item("MEDIUM", [el]));
    await session.judgeItem(item("MEDIUM", [{ ...el, startLine: 19, endLine: 23 }]));
    expect(session.stats()).toMatchObject({ calls: 2, cacheHits: 0 });
  });

  it("collects observations across answers, deduplicated and redacted", async () => {
    const observation = {
      title: "Hardcoded key",
      description: "The file sets sk-abcdef1234567890 inline.",
      filePath: "src/app/api/a/route.ts",
      lineNumber: 3,
      severityHint: "high",
    };
    mocks.sendQualityPrompt
      .mockResolvedValueOnce(reply("FAIL", undefined, { observations: [observation, { title: "no description" }] }))
      .mockResolvedValueOnce(reply("FAIL", undefined, { observations: [observation] }));

    const result = await createJudgeSession(ctx()).judgeItem(item("CRITICAL", [element("a")]));

    expect(result.observations).toEqual([
      {
        title: "Hardcoded key",
        description: "The file sets sk-***REDACTED*** inline.",
        filePath: "src/app/api/a/route.ts",
        lineNumber: 3,
        severityHint: "HIGH",
      },
    ]);
    expect(JSON.stringify([...mocks.rows.values()].map((r) => r.answer))).not.toContain("sk-abcdef");
  });

  it("judges elements sorted on elementKey, at most 50, and reports the cap", async () => {
    mocks.sendQualityPrompt.mockResolvedValue(reply("PASS"));
    const elements = Array.from({ length: 52 }, (_, i) => element(`k${String(51 - i).padStart(2, "0")}`));

    const result = await createJudgeSession(ctx()).judgeItem(item("LOW", elements));

    expect(result.elementCapHit).toBe(true);
    expect(result.elements).toHaveLength(50);
    expect(result.elements[0].elementKey).toBe("k00");
    expect(result.elements[49].elementKey).toBe("k49");
  });
});
