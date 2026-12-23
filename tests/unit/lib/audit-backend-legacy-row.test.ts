import { beforeEach, describe, expect, it, vi } from "vitest";

// The SaaS wrote the instance engine under `audit.backend`. The fork
// reads and writes only `audit.engine`. An old row left in app_settings (a
// restored SaaS dump) must not pick the engine. The table below answers by
// key, so a reader that falls back to the old key finds the row.

const table = vi.hoisted(() => new Map<string, unknown>());

vi.mock("@/lib/logger", () => ({
  log: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    appSetting: {
      findUnique: vi.fn(async ({ where }: { where: { key: string } }) =>
        table.has(where.key) ? { value: table.get(where.key) } : null
      ),
      upsert: vi.fn(
        async ({ where, update }: { where: { key: string }; update: { value: unknown } }) => {
          table.set(where.key, update.value);
          return {};
        }
      ),
    },
  },
}));

import {
  getPersistedAuditBackend,
  resolveAuditBackend,
  setPersistedAuditBackend,
} from "@/lib/audit/backend";

const LEGACY_KEY = "audit.backend";

beforeEach(() => {
  table.clear();
  delete process.env.AUDIT_USE_CLI;
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.OPENROUTER_API_KEY;
});

describe("a legacy audit.backend row in app_settings", () => {
  it.each(["codex_cli", "claude_api", { engine: "codex_cli" }, { backend: "codex_cli" }])(
    "is not the persisted engine (value %j)",
    async (value) => {
      table.set(LEGACY_KEY, value);

      await expect(getPersistedAuditBackend()).resolves.toBeNull();
    }
  );

  it("leaves the instance default in place", async () => {
    table.set(LEGACY_KEY, "codex_cli");

    await expect(resolveAuditBackend()).resolves.toEqual({
      engine: "claude_cli",
      backend: "claude_cli",
      source: "auto",
    });
  });

  it("leaves the environment choice in place", async () => {
    process.env.AUDIT_USE_CLI = "false";
    process.env.ANTHROPIC_API_KEY = "test-key";
    table.set(LEGACY_KEY, "codex_cli");

    await expect(resolveAuditBackend()).resolves.toEqual({
      engine: "claude_sdk",
      backend: "claude_sdk",
      source: "environment",
    });
  });

  it("loses to an audit.engine row", async () => {
    table.set(LEGACY_KEY, "claude_api");
    table.set("audit.engine", "codex_cli");

    await expect(resolveAuditBackend()).resolves.toEqual({
      engine: "codex_cli",
      backend: "codex_cli",
      source: "database",
    });
  });

  it("is never written: saving the engine writes audit.engine only", async () => {
    table.set(LEGACY_KEY, "claude_api");

    await setPersistedAuditBackend("codex_cli");

    expect(table.get("audit.engine")).toBe("codex_cli");
    expect(table.get(LEGACY_KEY)).toBe("claude_api");
  });
});
