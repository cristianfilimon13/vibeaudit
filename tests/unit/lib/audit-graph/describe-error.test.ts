// A graph-index failure has to say WHY it failed.
//
// `CodeReviewGraphRunError` has always carried the subprocess's stderr, but the
// worker persisted and logged only `err.message`. A real failure therefore read
// as `code-review-graph exited with code 1` in the log, in
// `Project.graphIndexError` and in `AuditRun.errorMessage` — three places, none
// of them saying anything. Diagnosing it meant re-running the CLI by hand to
// see the traceback the worker had already been handed and thrown away.
import { describe, expect, it } from "vitest";

import {
  CodeReviewGraphMissingError,
  CodeReviewGraphRunError,
  describeGraphError,
} from "@/lib/audit/graph/wrapper-contract";

// From a real failure that killed an indexing run (repo path shortened): the
// last line is the whole diagnosis, and it was the part being discarded.
const REAL_TRACEBACK = `Traceback (most recent call last):
  File "/opt/bin/code-review-graph", line 10, in <module>
    sys.exit(main())
  File "/opt/code_review_graph/tools/_common.py", line 79, in _validate_repo_root
    raise ValueError(
ValueError: repo_root does not look like a project root (no .git, .svn, or .code-review-graph directory found): /repo/project`;

describe("describeGraphError", () => {
  it("appends the stderr a run error carries instead of discarding it", () => {
    const err = new CodeReviewGraphRunError(
      "code-review-graph exited with code 1",
      1,
      REAL_TRACEBACK
    );

    const described = describeGraphError(err);

    expect(described).toContain("code-review-graph exited with code 1");
    expect(described).toContain("repo_root does not look like a project root");
  });

  it("keeps the tail of a long stderr — python puts the exception line last", () => {
    const noise = Array.from({ length: 500 }, (_, i) => `  frame ${i}`).join("\n");
    const err = new CodeReviewGraphRunError(
      "code-review-graph exited with code 1",
      1,
      `${noise}\nValueError: the actual cause`
    );

    const described = describeGraphError(err);

    expect(described).toContain("ValueError: the actual cause");
    expect(described).not.toContain("frame 0\n");
    expect(described).toContain("…");
  });

  it("redacts secrets before they reach the persisted error message", () => {
    // The string this returns is written to Project.graphIndexError and
    // AuditRun.errorMessage — a subprocess traceback can echo an env value, and
    // the write-boundary rule applies to it like any other write.
    const err = new CodeReviewGraphRunError(
      "code-review-graph exited with code 1",
      1,
      "KeyError while reading config: DATABASE_PASSWORD=hunter2xyzzy"
    );

    const described = describeGraphError(err);

    expect(described).not.toContain("hunter2xyzzy");
    expect(described).toContain("REDACTED");
  });

  it("redacts the whole stderr before taking the tail, so a secret on the cut never shows half", () => {
    // The tail starts inside `DATABASE_PASSWORD`. Cut first, the tail reads
    // `SSWORD=hunter2xyzzy`, which no keyword matches, so the value would leak.
    const secret = "DATABASE_PASSWORD=hunter2xyzzy";
    const cutAt = secret.indexOf("SSWORD");
    const stderr = `${secret} ${"y".repeat(1_000 - (secret.length - cutAt) - 1)}`;
    expect(stderr.slice(-1_000).startsWith("SSWORD=hunter2xyzzy")).toBe(true);
    const err = new CodeReviewGraphRunError("code-review-graph exited with code 1", 1, stderr);

    const described = describeGraphError(err);

    expect(described).not.toContain("hunter2");
    expect(described).not.toContain("xyzzy");
    expect(described).toContain("…");
    expect(described.endsWith("y".repeat(50))).toBe(true);
  });

  it("returns the bare message when the run error captured no stderr", () => {
    const err = new CodeReviewGraphRunError("code-review-graph timed out", null, "   ");

    expect(describeGraphError(err)).toBe("code-review-graph timed out");
  });

  it("passes other errors through unchanged", () => {
    expect(describeGraphError(new CodeReviewGraphMissingError())).toBe(
      "code-review-graph CLI not found on PATH"
    );
    expect(describeGraphError(new Error("sqlite is locked"))).toBe("sqlite is locked");
  });

  it("stringifies a non-Error throw", () => {
    expect(describeGraphError("something odd")).toBe("something odd");
  });
});
