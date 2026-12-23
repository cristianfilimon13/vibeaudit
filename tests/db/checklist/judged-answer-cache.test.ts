/**
 * The durable judge cache against the real DB:
 * a second session on the same input makes 0 LLM calls and bumps useCount to
 * 2; a secret in the answer lands redacted in `judged_answers`; with
 * cacheDisabled no row is read or written.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { dbClient } from "../setup";

const mocks = vi.hoisted(() => ({ sendQualityPrompt: vi.fn() }));

vi.mock("@/lib/prisma", async () => {
  const setup = await import("../setup");
  return { prisma: setup.dbClient };
});

vi.mock("@/lib/audit/quality-llm", () => ({
  sendQualityPrompt: (...args: unknown[]) => mocks.sendQualityPrompt(...args),
}));

vi.mock("@/lib/audit/models", () => ({
  getQualityModel: () => "claude-sonnet-4-6",
}));

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import type { FindingSeverity } from "@/generated/prisma";
import { hashElementContent, type JudgeElement } from "@/lib/checklist/judge/elements";
import { createJudgeSession, type JudgeContext, type JudgeItemInput } from "@/lib/checklist/judge/judge";
import { JUDGE_PROMPT_VERSION } from "@/lib/checklist/judge/prompts";

const CHECK_KEY = "T07-DBTEST-CACHE";
const CONTENT = [
  "const client = new Client({",
  '  connectionString: "postgres://admin:hunter2@db.internal:5432/app",',
  "});",
].join("\n");

const element: JudgeElement = {
  elementKey: "element-db-1",
  filePath: "src/db.ts",
  lineNumber: 2,
  startLine: 1,
  endLine: 3,
  content: CONTENT,
  contentHash: hashElementContent(CONTENT),
};

function item(severity: FindingSeverity, itemContentHash = "t07-item-hash"): JudgeItemInput {
  return {
    checkKey: CHECK_KEY,
    itemContentHash,
    severity,
    criterion: "No credentials in source.",
    question: "Does this element embed a credential?",
    elements: [element],
  };
}

const ctx: JudgeContext = {
  projectId: "checklist-cache-test",
  engine: "claude_api",
  repoPath: "/tmp/repo",
  budgetUsd: 10,
  cacheDisabled: false,
};

function reply(verdict: "PASS" | "FAIL", title = "Token in env") {
  return {
    response: {
      content: JSON.stringify({
        verdict,
        reason: "The connection string postgres://admin:hunter2@db.internal:5432/app carries a password.",
        citation: 'connectionString: "postgres://admin:hunter2@db.internal:5432/app"',
        observations: [
          {
            title,
            description: "Also saw API_TOKEN=abc123secretvalue near the client.",
            filePath: "src/db.ts",
            lineNumber: 2,
          },
        ],
      }),
      model: "claude-sonnet-4-6",
      inputTokens: 800,
      outputTokens: 120,
    },
    viaCli: false,
  };
}

async function removeRows() {
  await dbClient.judgedAnswer.deleteMany({ where: { checkKey: CHECK_KEY } });
}

beforeEach(async () => {
  vi.clearAllMocks();
  await removeRows();
});
afterEach(removeRows);

describe("JudgedAnswer durable cache", () => {
  it("stores no location for A's reference to B even when B is also judged", async () => {
    const content = CONTENT.replace("client", "otherClient");
    const a = { ...element, elementKey: "element-db-0", filePath: "src/a.ts", content, contentHash: hashElementContent(content) };
    mocks.sendQualityPrompt.mockResolvedValueOnce(reply("FAIL", "From A")).mockResolvedValueOnce(reply("FAIL", "From B"));
    const input = { ...item("MEDIUM"), elements: [a, element] };
    await createJudgeSession(ctx).judgeItem(input);

    const rows = await dbClient.judgedAnswer.findMany({ where: { checkKey: CHECK_KEY }, take: 2 });
    expect(rows.map((row) => row.answer)).toEqual(expect.arrayContaining([
      expect.objectContaining({ observations: [expect.objectContaining({ title: "From A", filePath: null, lineNumber: null })] }),
      expect.objectContaining({ observations: [expect.objectContaining({ title: "From B", filePath: element.filePath, lineNumber: 2 })] }),
    ]));
    const cached = await createJudgeSession(ctx).judgeItem(input);
    expect(mocks.sendQualityPrompt).toHaveBeenCalledTimes(2);
    expect(cached.observations[0]).not.toHaveProperty("filePath");
    expect(cached.observations[0]).not.toHaveProperty("lineNumber");
  });

  it("a second session on the same input makes 0 LLM calls and useCount becomes 2", async () => {
    mocks.sendQualityPrompt.mockResolvedValue(reply("FAIL"));

    const first = createJudgeSession(ctx);
    const firstResult = await first.judgeItem(item("CRITICAL"));
    expect(firstResult.elements[0]).toMatchObject({ status: "FAIL", verified: true });
    expect(first.stats().calls).toBe(2);

    const second = createJudgeSession(ctx);
    const secondResult = await second.judgeItem(item("CRITICAL"));

    expect(mocks.sendQualityPrompt).toHaveBeenCalledTimes(2);
    expect(second.stats()).toMatchObject({ calls: 0, cacheHits: 2, costUsd: 0 });
    expect(secondResult.elements[0]).toEqual(firstResult.elements[0]);

    const rows = await dbClient.judgedAnswer.findMany({
      where: { checkKey: CHECK_KEY },
      orderBy: { cacheKey: "asc" },
    });
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.useCount).toBe(2);
      expect(row.model).toBe("claude-sonnet-4-6");
      expect(row.judgePromptVersion).toBe(JUDGE_PROMPT_VERSION);
      expect(row.cacheKey).toMatch(/^[0-9a-f]{64}$/);
      expect(Number(row.costUsd)).toBeGreaterThan(0);
      expect(row.lastUsedAt.getTime()).toBeGreaterThanOrEqual(row.createdAt.getTime());
    }
  });

  it("stores the answer with its secrets redacted", async () => {
    mocks.sendQualityPrompt.mockResolvedValue(reply("FAIL"));

    const result = await createJudgeSession(ctx).judgeItem(item("MEDIUM"));

    const row = await dbClient.judgedAnswer.findFirstOrThrow({ where: { checkKey: CHECK_KEY } });
    const stored = JSON.stringify(row.answer);
    expect(stored).not.toContain("hunter2");
    expect(stored).not.toContain("abc123secretvalue");
    expect(stored).toContain("***REDACTED***");
    expect(JSON.stringify(result)).not.toContain("hunter2");
    expect(result.observations[0].description).toContain("API_TOKEN=***REDACTED***");
  });

  it("with cacheDisabled no JudgedAnswer row is read or written", async () => {
    mocks.sendQualityPrompt.mockResolvedValue(reply("PASS"));
    await createJudgeSession(ctx).judgeItem(item("MEDIUM", "t07-seeded"));
    const before = await dbClient.judgedAnswer.findMany({ where: { checkKey: CHECK_KEY } });
    expect(before).toHaveLength(1);

    const disabled = createJudgeSession({ ...ctx, cacheDisabled: true });
    await disabled.judgeItem(item("MEDIUM", "t07-seeded"));
    await disabled.judgeItem(item("HIGH", "t07-other"));

    const after = await dbClient.judgedAnswer.findMany({ where: { checkKey: CHECK_KEY } });
    expect(after).toHaveLength(1);
    expect(after[0].useCount).toBe(1);
    expect(disabled.stats()).toMatchObject({ calls: 3, cacheHits: 0 });
  });
});
