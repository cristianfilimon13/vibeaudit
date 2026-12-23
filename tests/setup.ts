import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach, vi } from "vitest";

import { clearRepoLocalGitEnv } from "./git-env";

// A git hook (husky pre-commit) runs this suite with the outer repo's local git
// variables set, e.g. GIT_INDEX_FILE for a commit through a private index.
// Tests that create throwaway repos would inherit them and point git at the
// outer repo. Clear them before any test spawns git.
clearRepoLocalGitEnv();

// Baseline env so validateEnv() (src/lib/env.ts) succeeds in any test file.
// Many reads go through validateEnv(), which validates the WHOLE
// schema — without the two required vars present, an unrelated leaf read would
// throw "Environment validation failed". Tests that exercise env validation
// itself (tests/unit/lib/env.test.ts) set/delete vars explicitly per-case.
process.env.DATABASE_URL ??= "postgresql://test:test@localhost:5432/test";
// ≥ 32 chars: the OAuth token-encryption key is derived from AUTH_SECRET and
// rejects shorter secrets.
process.env.AUTH_SECRET ??= "test-auth-secret-at-least-32-chars-long";
// The baseline above lets validateEnv succeed in tests, so
// QUEUE_SIGNING_ENFORCE would default ON and reject the unsigned jobs
// these worker tests construct directly. Keep enforcement off in tests.
process.env.QUEUE_SIGNING_ENFORCE ??= "false";

afterEach(() => {
  cleanup();
});

// These suites isolate PostgreSQL. The session-bound client uses the same
// fixture as the route/worker. Real connection loss is exercised in tests/db.
vi.mock("@/lib/queue/project-lock", () => ({
  acquireProjectLock: async () => ({
    held: true,
    db: (await import("@/lib/prisma")).prisma,
    signal: new AbortController().signal,
    release: async () => {},
  }),
}));
