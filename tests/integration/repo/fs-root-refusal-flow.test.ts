// @vitest-environment node
/**
 * A filesystem project whose source leaves the allowed root after the copy was
 * built, with the real working copy on a real disk. The lib-level refusal has
 * its own tests (`fs-working-copy-failures.test.ts`); the repo-clone worker and
 * the detect-phases route each test their refusal path against a mock of the
 * copy. Here the real copy runs inside both callers: the worker must fail the
 * run with a public code, and the route must answer 400, not 500, and run no
 * detection on the old copy.
 *
 * Only the database, the queues, BullMQ, the session and the phase detector
 * are stubbed.
 */
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import { scrubProcessEnv } from "../../scrubbed-env";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn(), apiCall: vi.fn(), apiError: vi.fn() },
}));
vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: vi.fn().mockReturnValue({}),
}));

const graphQueueAdd = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("@/lib/queue/graph-index-queue", () => ({
  getGraphIndexQueue: () => ({ add: graphQueueAdd }),
}));
const promptQueueAdd = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("@/lib/queue/prompt-generation-queue", () => ({
  getPromptGenerationQueue: () => ({ add: promptQueueAdd }),
}));
const auditQueueAdd = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("@/lib/queue/audit-queue", () => ({
  getAuditQueue: () => ({ add: auditQueueAdd }),
}));

const mockTransitionRun = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/run-transitions", () => ({
  transitionRun: (...args: unknown[]) => mockTransitionRun(...args),
}));
vi.mock("@/lib/audit/run-checks", () => ({
  isRunCanceled: () => Promise.resolve(false),
}));
vi.mock("@/lib/audit/prompt-generator", () => ({
  projectNeedsPromptGeneration: () => Promise.resolve(false),
}));
vi.mock("@/lib/notifications/send-auto-start-failed-email", () => ({
  sendAutoStartFailedEmail: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/github/credentials", () => ({
  getCredentialForProject: vi.fn(),
  SourceDisconnectedError: class SourceDisconnectedError extends Error {},
}));

const mockGetAuthSession = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api/helpers", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/helpers")>();
  return { ...original, getAuthSession: mockGetAuthSession };
});

const mockDetectAuditPhases = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/phase-detector", () => ({
  detectAuditPhases: (...args: unknown[]) => mockDetectAuditPhases(...args),
}));

const mockProjectFindFirst = vi.hoisted(() => vi.fn());
const mockProjectUpdate = vi.hoisted(() => vi.fn());
const mockAuditRunFindUnique = vi.hoisted(() => vi.fn());
const mockAuditRunFindFirst = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => ({
  prisma: {
    $transaction(write: (tx: unknown) => Promise<unknown>) {
      return write(this);
    },
    auditRun: {
      findUnique: (...args: unknown[]) => mockAuditRunFindUnique(...args),
      findFirst: (...args: unknown[]) => mockAuditRunFindFirst(...args),
    },
    project: {
      findFirst: (...args: unknown[]) => mockProjectFindFirst(...args),
      update: (...args: unknown[]) => mockProjectUpdate(...args),
    },
  },
}));

type Processor = (job: { data: { projectId: string; auditRunId?: string } }) => Promise<void>;
const workerState = vi.hoisted(() => ({ processor: null as Processor | null }));
// The activity check of detect-phases runs on a real database in
// tests/db/audit/project-activity.test.ts. Here the project is idle.
vi.mock("@/lib/audit/project-activity", () => ({
  readProjectActivity: async () => null,
}));

vi.mock("bullmq", () => ({
  Worker: vi.fn().mockImplementation(function (this: Record<string, unknown>, _name: string, processor: Processor) {
    workerState.processor = processor;
    this.on = vi.fn();
    this.close = vi.fn().mockResolvedValue(undefined);
  }),
}));

import { POST as detectPhases } from "@/app/api/projects/[id]/detect-phases/route";
import { startRepoCloneWorker, stopRepoCloneWorker } from "@/lib/queue/repo-clone-worker";
import { getFsWorkingCopyPath, materializeFsWorkingCopy } from "@/lib/repo/fs-working-copy";

const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false
  );

let restoreEnv: () => Promise<void>;
let root: string;
let cloneBase: string;
let seq = 0;

beforeAll(async () => {
  // Git and the copy run as child processes: they get no host credential and
  // no GIT_DIR from a hook.
  restoreEnv = await scrubProcessEnv();
  root = await mkdtemp(join(tmpdir(), "vibeaudit-fs-refusal-"));
  cloneBase = join(root, "clones");
  await mkdir(cloneBase);
  vi.stubEnv("CLONE_BASE_DIR", cloneBase);
  vi.stubEnv("AUDIT_GRAPH_INDEXING_ENABLED", "true");
  startRepoCloneWorker();
});

afterAll(async () => {
  await stopRepoCloneWorker();
  vi.unstubAllEnvs();
  await restoreEnv();
  await rm(root, { recursive: true, force: true });
});

/** The allowed root of each case, and a folder outside it. */
let allowedRoot: string;
let otherRoot: string;

beforeEach(async () => {
  vi.clearAllMocks();
  mockProjectUpdate.mockResolvedValue({});
  mockTransitionRun.mockResolvedValue(true);
  mockAuditRunFindFirst.mockResolvedValue(null);
  mockGetAuthSession.mockResolvedValue({ user: { id: "user-1" } });
  // Detection never settles inside a test.
  mockDetectAuditPhases.mockReturnValue(new Promise(() => {}));
  allowedRoot = await mkdtemp(join(root, "allowed-"));
  otherRoot = await mkdtemp(join(root, "other-"));
  vi.stubEnv("FS_PROJECT_ROOT", allowedRoot);
  vi.stubEnv("ALLOW_FILESYSTEM_PROJECTS", "true");
});

/** A folder without git inside the allowed root. */
async function makeSource(): Promise<string> {
  const src = join(allowedRoot, `source-${++seq}`);
  await mkdir(join(src, "src"), { recursive: true });
  await writeFile(join(src, "src", "app.ts"), "export const version = 1;\n");
  return src;
}

function project(repoPath: string) {
  return {
    id: `proj-refusal-${++seq}`,
    repoType: "filesystem",
    repoPath,
    branch: "main",
    userId: "user-1",
    name: "Local app",
    autoStartFirstAudit: false,
    graphSkipped: false,
  };
}

async function runCloneJob(p: ReturnType<typeof project>, auditRunId: string) {
  mockProjectFindFirst.mockResolvedValue(p);
  expect(workerState.processor).not.toBeNull();
  await workerState.processor!({ data: { projectId: p.id, auditRunId } });
}

/** A project whose working copy the clone phase built while the source was allowed. */
async function projectWithCopy(): Promise<{ p: ReturnType<typeof project>; src: string; copy: string }> {
  const src = await makeSource();
  const p = project(src);
  await runCloneJob(p, `run-first-${p.id}`);
  const copy = getFsWorkingCopyPath(p.id);
  expect(await readFile(join(copy, "src", "app.ts"), "utf8")).toContain("version = 1");
  // Each case checks only the calls of its second job.
  vi.clearAllMocks();
  mockProjectUpdate.mockResolvedValue({});
  mockTransitionRun.mockResolvedValue(true);
  return { p, src, copy };
}

function expectCloneFailed(projectId: string, auditRunId: string, code: string) {
  expect(mockProjectUpdate).toHaveBeenLastCalledWith({
    where: { id: projectId, deletedAt: null },
    data: { repoStatus: "FAILED", repoCloneError: code },
  });
  expect(mockTransitionRun).toHaveBeenCalledWith(
    auditRunId,
    "FAILED",
    expect.anything(),
    expect.objectContaining({ failedPhase: "CLONE" }),
    expect.objectContaining({ project: expect.anything() })
  );
  // No later phase picks up the old copy.
  expect(graphQueueAdd).not.toHaveBeenCalled();
  expect(promptQueueAdd).not.toHaveBeenCalled();
  expect(auditQueueAdd).not.toHaveBeenCalled();
}

function postDetect(projectId: string) {
  return detectPhases(
    new NextRequest(`http://localhost/api/projects/${projectId}/detect-phases`, { method: "POST" }),
    { params: Promise.resolve({ id: projectId }) }
  );
}

// Real copies on a real disk: a cold run takes seconds, not milliseconds.
describe("the clone phase, once the source is outside the allowed root", { timeout: 30_000 }, () => {
  it("fails the run with source_outside_root after FS_PROJECT_ROOT moves, and keeps the old copy as it was", async () => {
    const { p, src, copy } = await projectWithCopy();
    await writeFile(join(src, "src", "app.ts"), "export const version = 2;\n");
    // The operator points the allowed root at another folder.
    vi.stubEnv("FS_PROJECT_ROOT", otherRoot);

    await expect(runCloneJob(p, "run-moved")).rejects.toMatchObject({ code: "source_outside_root" });

    expectCloneFailed(p.id, "run-moved", "source_outside_root");
    // The copy is not refreshed from a source outside the root.
    expect(await readFile(join(copy, "src", "app.ts"), "utf8")).toContain("version = 1");
  });

  it("fails the run with filesystem_disabled once filesystem projects are switched off", async () => {
    const { p } = await projectWithCopy();
    vi.stubEnv("ALLOW_FILESYSTEM_PROJECTS", "false");

    await expect(runCloneJob(p, "run-off")).rejects.toMatchObject({ code: "filesystem_disabled" });

    expectCloneFailed(p.id, "run-off", "filesystem_disabled");
  });

  it("fails the run with filesystem_disabled once FS_PROJECT_ROOT is blank", async () => {
    const { p } = await projectWithCopy();
    vi.stubEnv("FS_PROJECT_ROOT", "");

    await expect(runCloneJob(p, "run-blank")).rejects.toMatchObject({ code: "filesystem_disabled" });

    expectCloneFailed(p.id, "run-blank", "filesystem_disabled");
  });

  it("builds no first copy for a source that is outside the root from the start", async () => {
    const src = await makeSource();
    const p = project(src);
    vi.stubEnv("FS_PROJECT_ROOT", otherRoot);

    await expect(runCloneJob(p, "run-never")).rejects.toMatchObject({ code: "source_outside_root" });

    expectCloneFailed(p.id, "run-never", "source_outside_root");
    expect(await exists(getFsWorkingCopyPath(p.id))).toBe(false);
  });
});

describe("POST /api/projects/[id]/detect-phases, once the source is outside the allowed root", { timeout: 30_000 }, () => {
  /** A project whose working copy already exists, as the clone phase left it. */
  async function projectWithBuiltCopy() {
    const src = await makeSource();
    const p = project(src);
    const copy = await materializeFsWorkingCopy({ projectId: p.id, sourcePath: src, branch: p.branch });
    mockProjectFindFirst.mockResolvedValue({ id: p.id, repoType: p.repoType, repoPath: p.repoPath, branch: p.branch });
    return { p, src, copy };
  }

  it("answers 400 with source_outside_root and no server path, detects nothing, and detects again once the root is back", async () => {
    const { p, src, copy } = await projectWithBuiltCopy();
    vi.stubEnv("FS_PROJECT_ROOT", otherRoot);

    const refused = await postDetect(p.id);
    const body = await refused.json();

    expect(refused.status).toBe(400);
    expect(body).toEqual({
      error: "source_outside_root: the source folder is outside the allowed filesystem root",
      errors: { code: "source_outside_root" },
    });
    const text = JSON.stringify(body);
    expect(text).not.toContain(src);
    expect(text).not.toContain(cloneBase);
    // The existing copy is not read.
    expect(mockDetectAuditPhases).not.toHaveBeenCalled();

    // The refusal leaves no "detecting" mark: the next request after the fix starts detection.
    vi.stubEnv("FS_PROJECT_ROOT", allowedRoot);
    const accepted = await postDetect(p.id);

    expect(accepted.status).toBe(202);
    expect(mockDetectAuditPhases).toHaveBeenCalledWith(
      p.id,
      copy,
      expect.objectContaining({ userId: "user-1" })
    );
  });

  it("answers 400 with filesystem_disabled once filesystem projects are switched off", async () => {
    const { p } = await projectWithBuiltCopy();
    vi.stubEnv("ALLOW_FILESYSTEM_PROJECTS", "false");

    const refused = await postDetect(p.id);

    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({
      error: "filesystem_disabled: filesystem projects are turned off on this instance",
      errors: { code: "filesystem_disabled" },
    });
    expect(mockDetectAuditPhases).not.toHaveBeenCalled();
  });
});
