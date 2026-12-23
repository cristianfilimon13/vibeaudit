import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AuditDomain } from "@/generated/prisma";

const fsState = vi.hoisted(() => ({
  readdirCount: 0,
}));

const gitState = vi.hoisted(() => ({
  checkoutMock: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("fs/promises", async () => {
  const actual = await vi.importActual<typeof import("fs/promises")>("fs/promises");

  return {
    ...actual,
    readdir: vi.fn(async (...args: Parameters<typeof actual.readdir>) => {
      fsState.readdirCount += 1;
      return actual.readdir(...args);
    }),
  };
});

vi.mock("@/lib/github/git-process", () => ({
  runGitInGroup: gitState.checkoutMock,
}));

vi.mock("@/lib/logger", () => ({
  log: {
    info: vi.fn(),
    warn: vi.fn(),
  },
}));

import {
  buildContext,
  createContextSession,
} from "@/lib/audit/context-builder";
import { log } from "@/lib/logger";

// CLONE_BASE_DIR for the tests: a filesystem working copy sits at
// `<base>/fs/<projectId>`.
let cloneBase: string;

beforeAll(async () => {
  cloneBase = await mkdtemp(join(tmpdir(), "vibeaudit-context-base-"));
  await mkdir(join(cloneBase, "fs"));
  await mkdir(join(cloneBase, "fixtures"));
});

afterAll(async () => {
  await rm(cloneBase, { recursive: true, force: true });
});

async function createRepoFixture({
  workingCopy = false,
}: { workingCopy?: boolean } = {}): Promise<string> {
  const repoPath = await mkdtemp(
    workingCopy ? join(cloneBase, "fs", "p") : join(cloneBase, "fixtures", "repo-")
  );
  // A `.git` entry marks a git work tree: buildContext only checks out there.
  // The walker skips `.git`, so the readdir counts below are unchanged.
  await mkdir(join(repoPath, ".git"));
  await mkdir(join(repoPath, "src"), { recursive: true });
  await mkdir(join(repoPath, ".github", "workflows"), { recursive: true });
  await writeFile(join(repoPath, "package.json"), '{"name":"demo"}');
  await writeFile(join(repoPath, "src", "auth.ts"), "export const token = true;\n");
  await writeFile(join(repoPath, "src", "page.tsx"), "export default function Page() { return null; }\n");
  await writeFile(join(repoPath, ".env"), "SECRET_KEY=real-secret\n");
  await writeFile(join(repoPath, ".env.example"), "SECRET_KEY=example\n");
  await writeFile(join(repoPath, ".env.template"), "SECRET_KEY=template\n");
  await writeFile(join(repoPath, ".env.sample"), "SECRET_KEY=sample\n");
  await writeFile(
    join(repoPath, ".github", "workflows", "ci.yml"),
    "name: CI\non: [push]\n"
  );
  await writeFile(join(repoPath, ".secret"), "should stay hidden\n");
  return repoPath;
}

describe("buildContext", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fsState.readdirCount = 0;
    gitState.checkoutMock.mockReset().mockResolvedValue(undefined);
    vi.stubEnv("CLONE_BASE_DIR", cloneBase);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("memoizes repo walks and branch checkout within a shared session", async () => {
    const repoPath = await createRepoFixture();
    const session = createContextSession();

    const securityContext = await buildContext(repoPath, AuditDomain.SECURITY, "main", {
      session,
    });
    const architectureContext = await buildContext(
      repoPath,
      AuditDomain.ARCHITECTURE,
      "main",
      { session }
    );

    expect(gitState.checkoutMock).toHaveBeenCalledTimes(1);
    expect(gitState.checkoutMock).toHaveBeenCalledWith(
      ["-c", "core.symlinks=false", "checkout", "main", "--"],
      expect.objectContaining({ cwd: repoPath, signal: expect.any(AbortSignal) })
    );
    expect(fsState.readdirCount).toBe(4);
    expect(securityContext).toContain("--- src/auth.ts ---");
    expect(architectureContext).toContain("--- src/page.tsx ---");
  });

  it("blocks a concurrent caller from reading files until checkout resolves", async () => {
    // Two parallel buildContext calls share one session. The first
    // starts the checkout; the second must await the SAME in-flight checkout and
    // not read repo files from a worktree mid-checkout. With the old
    // started-not-completed Set, the second caller skipped checkout and walked
    // the repo immediately — reading a stale/wrong worktree state.
    const repoPath = await createRepoFixture();
    const session = createContextSession();

    let resolveCheckout: (() => void) | null = null;
    const checkoutGate = new Promise<void>((resolve) => {
      resolveCheckout = () => resolve();
    });
    gitState.checkoutMock.mockReset().mockReturnValue(checkoutGate);

    const first = buildContext(repoPath, AuditDomain.SECURITY, "main", {
      session,
    });
    const second = buildContext(repoPath, AuditDomain.ARCHITECTURE, "main", {
      session,
    });

    // Let both calls run up to their first suspension point.
    await new Promise((resolve) => setTimeout(resolve, 20));

    // Checkout is still pending → neither caller may have walked the repo yet.
    expect(fsState.readdirCount).toBe(0);

    resolveCheckout!();
    await Promise.all([first, second]);

    // Single shared checkout; the walk only runs after it resolves.
    expect(gitState.checkoutMock).toHaveBeenCalledTimes(1);
    expect(fsState.readdirCount).toBeGreaterThan(0);
  });

  it("rejects both callers with the same checkout error and reads no files", async () => {
    // In a filesystem working copy, a failed checkout does not fall back to the
    // current branch: that would audit a branch other than the project's. Both
    // callers share the one rejected checkout, so neither walks a worktree on
    // the wrong branch.
    const repoPath = await createRepoFixture({ workingCopy: true });
    const session = createContextSession();

    gitState.checkoutMock
      .mockReset()
      .mockRejectedValue(new Error("checkout failed"));

    const first = buildContext(repoPath, AuditDomain.SECURITY, "main", {
      session,
    });
    const second = buildContext(repoPath, AuditDomain.ARCHITECTURE, "main", {
      session,
    });

    const [firstResult, secondResult] = await Promise.allSettled([first, second]);

    expect(firstResult.status).toBe("rejected");
    expect(secondResult.status).toBe("rejected");
    expect((firstResult as PromiseRejectedResult).reason).toBe(
      (secondResult as PromiseRejectedResult).reason
    );
    expect(String((firstResult as PromiseRejectedResult).reason)).toMatch(
      /Failed to checkout branch "main"/
    );
    expect(gitState.checkoutMock).toHaveBeenCalledTimes(1);
    expect(fsState.readdirCount).toBe(0);
    expect(log.warn).not.toHaveBeenCalledWith(
      expect.stringContaining("using current"),
      expect.anything()
    );
  });

  it("preserves the previous behavior when no session is provided", async () => {
    const repoPath = await createRepoFixture();

    await buildContext(repoPath, AuditDomain.SECURITY, "main");
    await buildContext(repoPath, AuditDomain.ARCHITECTURE, "main");

    expect(gitState.checkoutMock).toHaveBeenCalledTimes(2);
    expect(fsState.readdirCount).toBe(8);
  });

  it("keeps domain-specific filtering when multiple domains share one session", async () => {
    const repoPath = await createRepoFixture();
    const session = createContextSession();

    const securityContext = await buildContext(repoPath, AuditDomain.SECURITY, "main", {
      session,
    });
    const dependenciesContext = await buildContext(
      repoPath,
      AuditDomain.DEPENDENCIES,
      "main",
      { session }
    );

    expect(securityContext).toContain("--- src/auth.ts ---");
    expect(dependenciesContext).toContain("--- package.json ---");
    expect(dependenciesContext).not.toContain("--- src/auth.ts ---");
    expect(dependenciesContext).not.toContain("--- src/page.tsx ---");
  });

  it("includes env templates but keeps real .env files out of security/devops context", async () => {
    const repoPath = await createRepoFixture();

    const securityContext = await buildContext(repoPath, AuditDomain.SECURITY, "main");
    const devopsContext = await buildContext(repoPath, AuditDomain.DEVOPS, "main");

    for (const context of [securityContext, devopsContext]) {
      expect(context).toContain("--- .env.example ---");
      expect(context).toContain("--- .env.template ---");
      expect(context).toContain("--- .env.sample ---");
      expect(context).not.toContain("--- .env ---");
      expect(context).not.toContain("real-secret");
    }
  });

  it("includes .github workflows but keeps other dot-files excluded", async () => {
    const repoPath = await createRepoFixture();

    const context = await buildContext(repoPath, AuditDomain.DEVOPS, "main");

    expect(context).toContain("--- .github/workflows/ci.yml ---");
    expect(context).not.toContain("--- .secret ---");
  });

  it("skips a symlink to a sibling folder that shares the repo path as a prefix", async () => {
    const repoPath = await createRepoFixture();
    const sibling = `${repoPath}-x`;
    await mkdir(sibling);
    await writeFile(join(sibling, "auth.ts"), "export const sibling = true;\n");
    await symlink(sibling, join(repoPath, "linked"));

    const context = await buildContext(repoPath, AuditDomain.SECURITY, "main");

    expect(context).toContain("--- src/auth.ts ---");
    expect(context).not.toContain("linked");
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith("[ContextBuilder] Skipping path outside repo", {
      path: join(repoPath, "linked"),
      resolved: await realpath(sibling),
    });
  });
});
