// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from "vitest";

const logMock = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));
vi.mock("@/lib/logger", () => ({ log: logMock }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { AnswerIntegrityError, type IntegrityReason } from "@/lib/audit/answer-integrity";
import { KeyInvalidError } from "@/lib/audit/anthropic-key";
import { AuditCanceledError } from "@/lib/audit/cancellation";
import { CircuitOpenError } from "@/lib/audit/circuit-breaker";
import { CliOutputTooLargeError } from "@/lib/audit/cli-process";
import { CodexModelRefusedError } from "@/lib/audit/codex-cli-client";
import { publicFailureReason } from "@/lib/audit/domain-failure";
import {
  FAILURE_TEXT_MAX_CHARS,
  publicFailureNote,
  publicFailureText,
  type FailurePhase,
} from "@/lib/audit/failure-text";
import {
  CodeReviewGraphMissingError,
  CodeReviewGraphRunError,
} from "@/lib/audit/graph/wrapper-contract";
import { RepoPathError } from "@/lib/audit/tools/path-guard";
import { githubAccessErrorMessage } from "@/lib/github/access-error-copy";
import { CloneRebuildError } from "@/lib/github/ensure-safe-clone";
import {
  CloneMissingError,
  GithubRepoChangedError,
  MissingInstallationError,
  MissingPatError,
  ProjectCredentialError,
  RemoteBranchNotFoundError,
  SourceDisconnectedError,
} from "@/lib/github/errors";
import { GithubUnavailableError } from "@/lib/github/fetch-deadline";
import { DiskSpaceError } from "@/lib/github/repo-manager";
import { FsWorkingCopyError } from "@/lib/repo/fs-working-copy";

const SERVER_PATH = "/srv/repos/proj-1/src/config.ts";
const FAKE_KEY = "sk-test1234567890abcdefghij";
const RAW_DETAIL = `ENOENT: open ${SERVER_PATH} (key ${FAKE_KEY})`;

const onRun = { phase: "audit", runId: "run-1", projectId: "proj-1" } as const;

beforeEach(() => {
  vi.clearAllMocks();
});

describe("publicFailureText — an error with a public message", () => {
  it("gives the public message, not the internal one", () => {
    const error = new FsWorkingCopyError(
      "source_unreadable",
      "cannot read the source directory /srv/projects/acme"
    );

    const text = publicFailureText(error, { ...onRun, phase: "clone" });

    expect(text).toBe(error.publicMessage);
    expect(text).not.toContain("/srv/projects/acme");
  });

  it("works for any class that defines one", () => {
    const error = new CliOutputTooLargeError(1024);

    expect(publicFailureText(error, onRun)).toBe(error.publicMessage);
  });

  it("the errors that describe a clone expose only fixed copy and disk counts", () => {
    const disk = new DiskSpaceError(600 * 1024 * 1024, 100 * 1024 * 1024);
    const rebuild = new CloneRebuildError({ cause: new Error(RAW_DETAIL) });

    expect(disk.publicMessage).toBe(disk.message);
    expect(rebuild.publicMessage).toBe(rebuild.message);
    expect(rebuild.publicMessage).not.toContain(SERVER_PATH);
  });

  it("does not trust a public message that is not a string", () => {
    const error = Object.assign(new Error(RAW_DETAIL), { publicMessage: { text: RAW_DETAIL } });

    expect(publicFailureText(error, onRun)).toBe(
      "Audit failed. The details are in the server log (run run-1)."
    );
  });
});

describe("publicFailureText — a GitHub access refusal", () => {
  it.each([
    ["source_disconnected", new SourceDisconnectedError("proj-1", "source_disconnected")],
    ["installation_suspended", new SourceDisconnectedError("proj-1", "installation_suspended")],
    ["github_repo_changed", new GithubRepoChangedError("proj-1")],
  ] as const)("gives the copy of %s", (code, error) => {
    const copy = githubAccessErrorMessage(code);

    expect(copy).not.toBeNull();
    expect(publicFailureText(error, { ...onRun, phase: "clone" })).toBe(copy);
  });
});

describe("publicFailureText — a known error class", () => {
  it("keeps a GitHub transport diagnostic in the log and gives the owner fixed copy", () => {
    const error = new GithubUnavailableError(RAW_DETAIL);

    expect(publicFailureText(error, onRun)).toBe("GitHub is unavailable");
    expect(logMock.error).toHaveBeenCalledExactlyOnceWith(
      "failure_text_detail",
      expect.objectContaining({ error: RAW_DETAIL })
    );
  });

  it.each([
    ["MissingPatError", new MissingPatError("proj-1")],
    ["MissingInstallationError", new MissingInstallationError("proj-1")],
    ["ProjectCredentialError", new ProjectCredentialError("proj-1")],
    ["CloneMissingError", new CloneMissingError()],
    ["RemoteBranchNotFoundError", new RemoteBranchNotFoundError("fix/auth")],
    ["DiskSpaceError", new DiskSpaceError(600 * 1024 * 1024, 100 * 1024 * 1024)],
    ["GithubUnavailableError", new GithubUnavailableError()],
    ["CircuitOpenError", new CircuitOpenError()],
    ["KeyInvalidError", new KeyInvalidError(401)],
    ["AuditCanceledError", new AuditCanceledError()],
    ["CodeReviewGraphMissingError", new CodeReviewGraphMissingError()],
    ["CloneRebuildError", new CloneRebuildError({ cause: new Error(RAW_DETAIL) })],
  ])("%s keeps its message", (_name, error) => {
    expect(publicFailureText(error, onRun)).toBe(error.message);
  });
});

describe("publicFailureText — any other error", () => {
  it("gives the generic text with the phase and the run, without the path and the key", () => {
    const text = publicFailureText(new Error(RAW_DETAIL), onRun);

    expect(text).toBe("Audit failed. The details are in the server log (run run-1).");
    expect(text).not.toContain("/srv/repos");
    expect(text).not.toContain("sk-test");
  });

  it("names the project when there is no run", () => {
    expect(
      publicFailureText(new Error(RAW_DETAIL), { phase: "graph_index", projectId: "proj-1" })
    ).toBe("Graph indexing failed. The details are in the server log (project proj-1).");
    expect(
      publicFailureText(new Error(RAW_DETAIL), {
        phase: "graph_index",
        runId: null,
        projectId: "proj-1",
      })
    ).toBe("Graph indexing failed. The details are in the server log (project proj-1).");
  });

  it("names neither when the caller has neither", () => {
    expect(publicFailureText(new Error(RAW_DETAIL), { phase: "launch" })).toBe(
      "Audit launch failed. The details are in the server log."
    );
  });

  it("keeps the path guard's diagnostic in the log", () => {
    const error = new RepoPathError("outside_repo", RAW_DETAIL);

    expect(publicFailureText(error, onRun)).toBe(
      "Audit failed. The details are in the server log (run run-1)."
    );
    expect(logMock.error).toHaveBeenCalledWith(
      "failure_text_detail",
      expect.objectContaining({ error: RAW_DETAIL })
    );
  });

  it.each([
    ["a string", RAW_DETAIL, RAW_DETAIL],
    ["a plain object", { message: RAW_DETAIL }, RAW_DETAIL],
    ["null", null, "null"],
    ["undefined", undefined, "undefined"],
  ])("takes %s as the thrown value", (_name, thrown, detail) => {
    expect(publicFailureText(thrown, onRun)).toBe(
      "Audit failed. The details are in the server log (run run-1)."
    );
    expect(logMock.error).toHaveBeenCalledExactlyOnceWith(
      "failure_text_detail",
      expect.objectContaining({ error: detail })
    );
  });

  // Its message names the store path, and its stderr holds a Python traceback.
  it("gives the generic text for a failed indexer process", () => {
    const error = new CodeReviewGraphRunError(
      `code-review-graph completed but produced no graph at ${SERVER_PATH}`,
      1,
      `Traceback (most recent call last):\n  File "${SERVER_PATH}"`
    );

    expect(publicFailureText(error, { ...onRun, phase: "graph_index" })).toBe(
      "Graph indexing failed. The details are in the server log (run run-1)."
    );
  });

  it("has its own text for every phase", () => {
    const phases: Record<FailurePhase, true> = {
      launch: true,
      clone: true,
      graph_index: true,
      prompt_generation: true,
      audit: true,
      domain: true,
      static_analysis: true,
      checklist: true,
      refinement: true,
      recheck: true,
      match: true,
      dead_letter: true,
    };

    const texts = Object.keys(phases).map((phase) =>
      publicFailureText(new Error("boom"), { phase: phase as FailurePhase, runId: "run-1" })
    );

    expect(new Set(texts).size).toBe(texts.length);
    for (const text of texts) {
      expect(text).toMatch(/^[A-Z].* failed\. The details are in the server log \(run run-1\)\.$/);
    }
  });
});

describe("publicFailureText — the length and the secrets", () => {
  it("cuts a long message", () => {
    const error = Object.assign(new Error("x"), { publicMessage: "a".repeat(5_000) });

    expect(publicFailureText(error, onRun)).toHaveLength(FAILURE_TEXT_MAX_CHARS);
    expect(FAILURE_TEXT_MAX_CHARS).toBe(1_000);
  });

  // Cut first, the key on the boundary would stay half in cleartext.
  it("masks a secret in a public message before the cut", () => {
    const error = Object.assign(new Error("x"), {
      publicMessage: `${"a".repeat(FAILURE_TEXT_MAX_CHARS - 10)} ${FAKE_KEY}`,
    });

    const text = publicFailureText(error, onRun);

    expect(text.length).toBeLessThanOrEqual(FAILURE_TEXT_MAX_CHARS);
    expect(text).not.toContain("sk-test");
  });
});

describe("publicFailureText — a failed domain", () => {
  // The run page and the export show a stored reason only when they know its
  // form, so each text the domain phase can store has to be on that list.
  const storedReason = (error: unknown, context: { runId?: string; projectId?: string }) => {
    const text = publicFailureText(error, { phase: "domain", ...context });
    return {
      text,
      shown: publicFailureReason({
        grade: null,
        findingsCompleteAt: null,
        markdownRaw: `# SECURITY Audit Failed\n\nError: ${text}`,
        auditPrompt: { domain: "SECURITY" },
      }),
    };
  };

  const integrityReasons: IntegrityReason[] = [
    "answer_interrupted",
    "answer_refused",
    "no_report",
    "end_not_proven",
    "findings_lost",
  ];

  it.each<[string, unknown]>([
    ["an unknown error", new Error(RAW_DETAIL)],
    ["an output over the limit", new CliOutputTooLargeError(1024)],
    ["an output over a limit in MiB", new CliOutputTooLargeError(50 * 1024 * 1024)],
    ["a rejected key", new KeyInvalidError(401)],
    ["an open circuit", new CircuitOpenError()],
    ["a refused Codex model", new CodexModelRefusedError(RAW_DETAIL, "openai/gpt-5.4:high")],
    ["a refused Codex default", new CodexModelRefusedError(RAW_DETAIL, undefined)],
    ["a refused Codex model with an odd name", new CodexModelRefusedError(RAW_DETAIL, "a b")],
    ...integrityReasons.map((reason): [string, unknown] => [
      reason,
      new AnswerIntegrityError(reason, { state: "complete" }, null),
    ]),
  ])("shows the stored reason of %s", (_what, error) => {
    const { text, shown } = storedReason(error, { runId: "cmf3k2a9x0001-run_1" });

    expect(shown).toBe(text);
  });

  it("shows the reason with a project reference, or with none", () => {
    for (const context of [{ projectId: "proj-1" }, {}]) {
      const { text, shown } = storedReason(new Error(RAW_DETAIL), context);
      expect(shown).toBe(text);
    }
  });
});

describe("publicFailureText — the log", () => {
  it("logs the raw detail with the run and the project", () => {
    publicFailureText(new Error(RAW_DETAIL), onRun);

    expect(logMock.error).toHaveBeenCalledExactlyOnceWith("failure_text_detail", {
      phase: "audit",
      runId: "run-1",
      projectId: "proj-1",
      error: RAW_DETAIL,
    });
  });

  it("logs the internal message of an error that has a public one", () => {
    const error = new FsWorkingCopyError("copy_failed", "cp failed in /srv/repos/fs/proj-1");

    publicFailureText(error, { ...onRun, phase: "clone" });

    expect(logMock.error).toHaveBeenCalledExactlyOnceWith(
      "failure_text_detail",
      expect.objectContaining({ error: "copy_failed: cp failed in /srv/repos/fs/proj-1" })
    );
  });

  it("logs the traceback of a failed indexer process", () => {
    publicFailureText(
      new CodeReviewGraphRunError("code-review-graph exited with code 1", 1, "KeyError: 'node'"),
      { ...onRun, phase: "graph_index" }
    );

    expect(logMock.error).toHaveBeenCalledExactlyOnceWith(
      "failure_text_detail",
      expect.objectContaining({
        error: expect.stringMatching(/exited with code 1[\s\S]*KeyError: 'node'/),
      })
    );
  });
});

describe("publicFailureNote", () => {
  it("keeps a text that the app wrote, and logs nothing", () => {
    expect(publicFailureNote("git HEAD unavailable")).toBe("git HEAD unavailable");
    expect(logMock.error).not.toHaveBeenCalled();
  });

  it("masks and cuts like any other failure text", () => {
    const text = publicFailureNote(`${FAKE_KEY} ${"a".repeat(5_000)}`);

    expect(text).toHaveLength(FAILURE_TEXT_MAX_CHARS);
    expect(text).not.toContain("sk-test");
  });
});
