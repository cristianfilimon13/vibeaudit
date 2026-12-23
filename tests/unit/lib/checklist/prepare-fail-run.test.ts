// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { OpengrepBinaryError, OpengrepScanError, verifyOpengrepBinary } from "@/lib/checklist/opengrep/run";
import { prepareChecklistRun } from "@/lib/checklist/run/prepare";
import { runChecklistScan } from "@/lib/checklist/run/scan";
import { log } from "@/lib/logger";

const mocks = vi.hoisted(() => ({
  existing: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  failRun: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    auditRun: {
      findUnique: async () => ({
        compiledDomains: ["SECURITY"],
        engine: "claude_cli",
        project: { id: "project-1", useByok: false },
      }),
      updateMany: mocks.failRun,
    },
    checklistVersion: { findFirst: async () => ({ id: "version-1", items: [] }) },
    checklistRun: { findUnique: mocks.existing, create: mocks.create, update: mocks.update },
    checkResult: { findMany: async () => [] },
  },
}));
vi.mock("@/lib/logger", () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/env", () => ({ validateEnv: () => ({}) }));
vi.mock("@/lib/github/repo-manager", () => ({ resolveLocalPath: () => "/repo" }));
vi.mock("@/lib/audit/backend", () => ({ resolveAuditBackend: async () => ({ engine: "claude_cli" }) }));
vi.mock("@/lib/audit/context-builder", () => ({ listRepoFiles: async () => [] }));
vi.mock("@/lib/checklist/code-ref", () => ({ computeCodeRef: async () => ({ codeRef: "head" }) }));
vi.mock("@/lib/checklist/judge/judge", () => ({ createJudgeSession: vi.fn(), judgeModelKey: vi.fn() }));
vi.mock("@/lib/checklist/opengrep/run", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/checklist/opengrep/run")>()),
  verifyOpengrepBinary: vi.fn(),
}));
vi.mock("@/lib/checklist/run/scan", () => ({
  buildScanPlan: () => ({ rulesYaml: "rules: []" }),
  runChecklistScan: vi.fn(),
}));

const detail = "cannot read /srv/clones/project-1 sk-test1234567890abcdef";
const errorMessage = "Checklist failed. The details are in the server log (run run-1).";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.failRun.mockResolvedValue({ count: 1 });
  mocks.create.mockResolvedValue({ id: "checklist-1" });
  mocks.update.mockResolvedValue({ id: "checklist-1" });
});

describe("prepareChecklistRun failures", () => {
  it("keeps the binary check detail out of the audit run", async () => {
    vi.mocked(verifyOpengrepBinary).mockRejectedValueOnce(new OpengrepBinaryError(detail));

    expect(await prepareChecklistRun("run-1", { hasGraph: false })).toEqual({ status: "failed" });
    expect(mocks.failRun).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "FAILED", failedPhase: "CHECKS", errorMessage }),
    }));
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it.each(["create", "update"] as const)("stores the same public scan failure on %s and on the audit", async (write) => {
    mocks.existing.mockResolvedValueOnce(write === "update" ? { id: "checklist-1" } : null);
    vi.mocked(verifyOpengrepBinary).mockResolvedValueOnce({ version: "1", sha256: "test", path: "/bin/opengrep" });
    vi.mocked(runChecklistScan).mockRejectedValueOnce(new OpengrepScanError(detail, 1, []));

    expect(await prepareChecklistRun("run-1", { hasGraph: false })).toEqual({ status: "failed" });
    expect(mocks[write]).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "FAILED", errorMessage }),
    }));
    expect(mocks.failRun).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "FAILED", failedPhase: "CHECKS", errorMessage }),
    }));
    expect(log.error).toHaveBeenCalledWith("failure_text_detail", {
      phase: "checklist", projectId: "project-1", runId: "run-1", error: detail,
    });
  });
});
