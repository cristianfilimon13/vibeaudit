import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AuditDomain } from "@/generated/prisma";

const gitState = vi.hoisted(() => ({
  checkout: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/github/git-process", () => ({
  runGitInGroup: gitState.checkout,
}));

vi.mock("@/lib/logger", () => ({
  log: {
    info: vi.fn(),
    warn: vi.fn(),
  },
}));

import { buildContext, createContextSession } from "@/lib/audit/context-builder";
import { log } from "@/lib/logger";

// CLONE_BASE_DIR for the tests: a filesystem working copy sits at
// `<base>/fs/<projectId>`, a GitHub clone at `<base>/<projectId>`.
let cloneBase: string;

beforeAll(async () => {
  cloneBase = await mkdtemp(join(tmpdir(), "vibeaudit-context-base-"));
  await mkdir(join(cloneBase, "fs"));
});

async function makeRepo({
  git = true,
  at = "tmp",
}: { git?: boolean; at?: "tmp" | "working-copy" | "github-clone" } = {}): Promise<string> {
  const parent =
    at === "working-copy"
      ? join(cloneBase, "fs", "p")
      : at === "github-clone"
        ? join(cloneBase, "p")
        : join(tmpdir(), "vibeaudit-context-builder-");
  const repoPath = await mkdtemp(parent);
  // A `.git` entry marks a git work tree: buildContext only checks out there.
  if (git) await mkdir(join(repoPath, ".git"));
  await mkdir(join(repoPath, "src", "app"), { recursive: true });
  await mkdir(join(repoPath, "prisma"), { recursive: true });
  await writeFile(join(repoPath, "package.json"), '{"name":"sample"}\n');
  await writeFile(join(repoPath, "tsconfig.json"), '{"compilerOptions":{}}\n');
  await writeFile(join(repoPath, "src", "app", "route.ts"), "export function GET() {}\n");
  await writeFile(join(repoPath, "src", "auth.ts"), "export const auth = true;\n");
  await writeFile(join(repoPath, "src", "large.ts"), "x".repeat(100_001));
  await writeFile(join(repoPath, "prisma", "schema.prisma"), "model User { id String @id }\n");
  await writeFile(join(repoPath, ".env"), "SECRET=real\n");
  await writeFile(join(repoPath, ".env.example"), "SECRET=placeholder\n");
  return repoPath;
}

describe("buildContext", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    gitState.checkout.mockReset().mockResolvedValue(undefined);
    vi.stubEnv("CLONE_BASE_DIR", cloneBase);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("stops a checkout on its own deadline while the project lock is still held", async () => {
    const repoPath = await makeRepo({ at: "github-clone" });
    const deadline = new AbortController();
    const lock = new AbortController();
    const reason = new Error("checkout timeout");
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
    gitState.checkout.mockImplementationOnce(async (_, { signal }) => {
      deadline.abort(reason);
      expect(signal.aborted).toBe(true);
    });
    await expect(buildContext(repoPath, AuditDomain.SECURITY, "main", {
      signal: lock.signal,
    })).rejects.toBe(reason);
    expect(timeout).toHaveBeenCalledWith(10 * 60_000);
    expect(lock.signal.aborted).toBe(false);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("assembles general files plus files relevant to the requested domain", async () => {
    const repoPath = await makeRepo();

    const context = await buildContext(repoPath, AuditDomain.SECURITY, "main");

    expect(gitState.checkout).toHaveBeenCalledWith(
      ["-c", "core.symlinks=false", "checkout", "main", "--"],
      expect.objectContaining({ cwd: repoPath, signal: expect.any(AbortSignal) })
    );
    expect(context).toContain("--- package.json ---");
    expect(context).toContain("--- tsconfig.json ---");
    expect(context).toContain("--- prisma/schema.prisma ---");
    expect(context).toContain("--- src/auth.ts ---");
    expect(context).toContain("--- .env.example ---");
    expect(context).not.toContain("--- .env ---");
    expect(context).not.toContain("SECRET=real");
  });

  it("returns an empty context for an empty repository", async () => {
    const repoPath = await mkdtemp(join(tmpdir(), "vibeaudit-context-empty-"));

    await expect(
      buildContext(repoPath, AuditDomain.CODE_QUALITY, "main"),
    ).resolves.toBe("");
  });

  // No silent fallback to the current branch in a working copy — it
  // would audit a branch other than the project's. The message reaches the
  // user, so it names no server path and no git output.
  it("throws a path-free error when the checkout fails in a filesystem working copy", async () => {
    const repoPath = await makeRepo({ at: "working-copy" });
    const gitError = new Error(`fatal: Unable to create '${repoPath}/.git/index.lock': File exists.`);
    gitState.checkout.mockRejectedValueOnce(gitError);

    const error = await buildContext(repoPath, AuditDomain.ARCHITECTURE, "feature").catch(
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(
      'Failed to checkout branch "feature" in the project\'s working copy',
    );
    expect((error as Error).cause).toBe(gitError);
    expect(log.warn).toHaveBeenCalledWith(
      "[ContextBuilder] Failed to checkout branch in the working copy",
      expect.objectContaining({ branch: "feature", repoPath, error: gitError.message }),
    );
    expect(log.warn).not.toHaveBeenCalledWith(
      expect.stringContaining("using current"),
      expect.anything(),
    );
  });

  // A GitHub clone is single-branch at the branch it was cloned on; a branch
  // changed later through the API does not re-clone it.
  it("falls back to the current branch with a warning when the checkout fails in a GitHub clone", async () => {
    const repoPath = await makeRepo({ at: "github-clone" });
    gitState.checkout.mockRejectedValueOnce(new Error("pathspec 'dev' did not match"));

    const context = await buildContext(repoPath, AuditDomain.ARCHITECTURE, "dev");

    expect(context).toContain("--- src/app/route.ts ---");
    expect(log.warn).toHaveBeenCalledWith(
      "[ContextBuilder] Failed to checkout branch, using current",
      expect.objectContaining({ branch: "dev", repoPath }),
    );
  });

  it("skips the checkout in a non-git directory and still reads the files", async () => {
    const repoPath = await makeRepo({ git: false });

    const context = await buildContext(repoPath, AuditDomain.ARCHITECTURE, "feature");

    expect(gitState.checkout).not.toHaveBeenCalled();
    expect(context).toContain("--- src/app/route.ts ---");
  });

  it("reuses a session's repo file list across domains", async () => {
    const repoPath = await makeRepo();
    const session = createContextSession();

    const securityContext = await buildContext(repoPath, AuditDomain.SECURITY, "main", {
      session,
    });
    const dataContext = await buildContext(repoPath, AuditDomain.DATA_MANAGEMENT, "main", {
      session,
    });

    expect(gitState.checkout).toHaveBeenCalledTimes(1);
    expect(securityContext).toContain("--- src/auth.ts ---");
    expect(dataContext).toContain("--- prisma/schema.prisma ---");
  });

  it("skips oversized files and stops before exceeding maxChars", async () => {
    const repoPath = await makeRepo();

    const context = await buildContext(repoPath, AuditDomain.CODE_QUALITY, "main", {
      maxChars: 140,
    });

    expect(context).not.toContain("--- src/large.ts ---");
    expect(context.length).toBeLessThanOrEqual(140);
  });

  it("skips symlinks that resolve outside the repository", async () => {
    const repoPath = await makeRepo();
    const outsidePath = join(await mkdtemp(join(tmpdir(), "vibeaudit-context-outside-")), "secret.ts");
    await writeFile(outsidePath, "export const leaked = true;\n");
    await symlink(outsidePath, join(repoPath, "src", "outside-link.ts"));

    const context = await buildContext(repoPath, AuditDomain.CODE_QUALITY, "main");

    expect(context).not.toContain("leaked");
    expect(context).not.toContain("outside-link.ts");
  });
});
