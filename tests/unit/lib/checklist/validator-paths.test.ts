// @vitest-environment node
/**
 * The compile validator reads the trial copy only inside its root. The trial
 * copy holds regular files, so these two refusals are defensive: a symlink in
 * the trial dir that leads out is never read, neither as the mutant file nor
 * as an inventory element. A refused element is skipped, never a compile
 * failure. Opengrep is stubbed, so the match can name the
 * symlink; the reads and the path checks are real.
 */
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockRunOpengrepScan = vi.hoisted(() => vi.fn());
const mockValidateOpengrepRules = vi.hoisted(() => vi.fn());

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock("@/lib/checklist/opengrep/run", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/checklist/opengrep/run")>()),
  runOpengrepScan: mockRunOpengrepScan,
  validateOpengrepRules: mockValidateOpengrepRules,
}));

import { validateCandidate, type ValidationContext } from "@/lib/checklist/compile/validator";
import type { OpengrepMatch } from "@/lib/checklist/opengrep/run";

import { baseCandidate, CHECK_KEY, USERS_ROUTE } from "../../../fixtures/checklist/validator/cases";

const ITEMS_ROUTE = "src/app/api/items/route.ts";
const ROUTE_SOURCE = "export async function GET(req: Request) {\n  const session = await requireAuth(req);\n  return Response.json({ session });\n}\n";

function inventoryMatch(file: string): OpengrepMatch {
  return {
    ruleId: `${CHECK_KEY}.inventory`,
    path: file,
    startLine: 1,
    startCol: 1,
    endLine: 4,
    endCol: 2,
    lines: ROUTE_SOURCE,
    metavars: { $FUNC: "GET" },
  };
}

describe("validateCandidate — a trial-copy symlink that leads out", () => {
  let trialDir: string;
  let outside: string;
  let ctx: ValidationContext;

  beforeEach(async () => {
    trialDir = await fs.mkdtemp(path.join(os.tmpdir(), "vibeaudit-validator-trial-"));
    outside = await fs.mkdtemp(path.join(os.tmpdir(), "vibeaudit-validator-trial-outside-"));
    await fs.mkdir(path.join(trialDir, path.dirname(ITEMS_ROUTE)), { recursive: true });
    await fs.mkdir(path.join(trialDir, path.dirname(USERS_ROUTE)), { recursive: true });
    await fs.writeFile(path.join(trialDir, ITEMS_ROUTE), ROUTE_SOURCE);
    // The outside file holds the mutant's `find` text: a read through the link would find it.
    await fs.writeFile(path.join(outside, "route.ts"), ROUTE_SOURCE);
    await fs.symlink(path.join(outside, "route.ts"), path.join(trialDir, USERS_ROUTE));
    ctx = { repoPath: trialDir, trialDir, files: [ITEMS_ROUTE, USERS_ROUTE], graphDbPath: null };
    mockValidateOpengrepRules.mockResolvedValue({ ok: true });
  });

  afterEach(async () => {
    vi.clearAllMocks();
    await fs.rm(trialDir, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  });

  it("rejects a mutant whose file resolves outside the project, before any read", async () => {
    mockRunOpengrepScan.mockResolvedValue({
      version: "test",
      matches: [inventoryMatch(ITEMS_ROUTE)],
      scannedPaths: [ITEMS_ROUTE],
      errors: [],
    });

    const result = await validateCandidate(baseCandidate(), ctx);

    expect(result.ok).toBe(false);
    expect(result.rejectedBy).toBe("MUTANT_NOT_DETECTED");
    expect(result.feedback).toContain(`Mutant file "${USERS_ROUTE}" resolves outside the project.`);
    // Only the trial run: no mutant scan ran on the outside file.
    expect(mockRunOpengrepScan).toHaveBeenCalledOnce();
  });

  it("skips an inventory element behind the symlink and keeps validating the others", async () => {
    mockRunOpengrepScan.mockResolvedValue({
      version: "test",
      matches: [inventoryMatch(ITEMS_ROUTE), inventoryMatch(USERS_ROUTE), violationMatch(USERS_ROUTE)],
      scannedPaths: [ITEMS_ROUTE, USERS_ROUTE],
      errors: [],
    });

    const result = await validateCandidate(baseCandidate(), ctx);

    // The candidate goes on to the mutant step: the skip is not a compile failure.
    expect(result.rejectedBy).toBe("MUTANT_NOT_DETECTED");
    expect(result.inventoryValid).toBe(true);
    // Only the element inside the project counts; its violation leaves with it.
    expect(result.trialResult.elementsExamined).toBe(1);
    expect(result.trialResult.failures).toEqual([]);
    expect(result.feedback).toContain(`Skipped "${USERS_ROUTE}": it resolves outside the project.`);
  });

  it("rejects the candidate as ZERO_ELEMENTS when every inventory element is behind the symlink", async () => {
    mockRunOpengrepScan.mockResolvedValue({
      version: "test",
      matches: [inventoryMatch(USERS_ROUTE)],
      scannedPaths: [USERS_ROUTE],
      errors: [],
    });

    const result = await validateCandidate(baseCandidate(), ctx);

    expect(result.ok).toBe(false);
    expect(result.rejectedBy).toBe("ZERO_ELEMENTS");
    expect(result.feedback).toContain(`Skipped "${USERS_ROUTE}": it resolves outside the project.`);
  });
});

function violationMatch(file: string): OpengrepMatch {
  return { ...inventoryMatch(file), ruleId: `${CHECK_KEY}.violation`, startLine: 2, endLine: 2 };
}
