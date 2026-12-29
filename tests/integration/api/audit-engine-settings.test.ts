import { readdir, stat } from "node:fs/promises";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appSettingsStore } from "@tests/helpers/app-settings-store";

const session = vi.hoisted(() => vi.fn());
const rateLimit = vi.hoisted(() => vi.fn());
const send = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth", () => ({ auth: session }));
vi.mock("@/lib/api/rate-limit-user", () => ({ enforceUserRateLimit: rateLimit }));
vi.mock("@/lib/audit/quality-llm", () => ({ sendQualityPrompt: send }));
vi.mock("@/lib/prisma", async () => {
  const { delegate } = (await import("@tests/helpers/app-settings-store")).appSettingsStore;
  const db = { appSetting: delegate };
  return { prisma: { ...db, $transaction: (fn: (tx: typeof db) => unknown) => fn(db) } };
});

import { GET, POST } from "@/app/api/admin/audit-backend/route";
import { POST as probe } from "@/app/api/admin/audit-backend/test/route";
import { CodexModelRefusedError } from "@/lib/audit/codex-cli-client";
import { resolveRunModel } from "@/lib/audit/cli-settings";
import { log } from "@/lib/logger";

function request(data: unknown) {
  return new NextRequest("http://localhost/api/admin/audit-backend", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  appSettingsStore.rows.clear();
  session.mockResolvedValue({ user: { id: "admin", isSuperAdmin: true } });
  rateLimit.mockResolvedValue(null);
  for (const key of ["AUDIT_USE_CLI", "CLAUDE_CLI_MODEL", "CODEX_CLI_MODEL", "OPENROUTER_API_KEY"]) {
    vi.stubEnv(key, undefined);
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("super-admin audit settings", () => {
  it.each([401, 403])("guards every read, change and test (%i)", async status => {
    session.mockResolvedValue(status === 401 ? null : { user: { id: "member", isSuperAdmin: false } });
    expect((await GET()).status).toBe(status);
    expect((await POST(request({ engine: "codex_cli" }))).status).toBe(status);
    expect((await probe(request({ engine: "codex_cli" }))).status).toBe(status);
    expect(send).not.toHaveBeenCalled();
    expect(appSettingsStore.rows.size).toBe(0);
  });

  it("keeps defaults, applies changes on the next launch and clears overrides independently", async () => {
    expect(await (await GET()).json()).toMatchObject({
      engine: "claude_cli", source: "auto",
      models: { claude_cli: { model: "sonnet" }, codex_cli: { model: "@default" } },
    });
    vi.stubEnv("AUDIT_USE_CLI", "true");
    vi.stubEnv("CODEX_CLI_MODEL", "from-env");
    const saved = await POST(request({
      engine: "codex_cli", claudeModel: " opus[1m] ", codexModel: "from-settings",
    }));
    expect(await saved.json()).toMatchObject({
      engine: "codex_cli", source: "database",
      models: {
        claude_cli: { model: "opus[1m]", source: "database" },
        codex_cli: { model: "from-settings", source: "database", fallback: "from-env" },
      },
    });
    const snapshot = await resolveRunModel("codex_cli");
    expect(snapshot).toBe("from-settings");
    const removed = await POST(request({ engine: null, codexModel: " " }));
    expect(await removed.json()).toMatchObject({
      engine: "claude_cli", source: "environment",
      models: {
        claude_cli: { model: "opus[1m]", source: "database" },
        codex_cli: { model: "from-env", source: "environment" },
      },
    });
    expect(await resolveRunModel("codex_cli", snapshot)).toBe("from-settings");
    expect(await resolveRunModel("codex_cli", null)).toBe("from-env");
    expect(await resolveRunModel("claude_api", "opus[1m]")).toBeNull();
    await POST(request({ claudeModel: "" }));
    expect(appSettingsStore.rows.size).toBe(0);
  });

  it("falls back and logs the setting key without echoing a corrupt value", async () => {
    vi.stubEnv("CLAUDE_CLI_MODEL", "from-env");
    const warn = vi.spyOn(log, "warn");
    appSettingsStore.rows.set("audit.claude_cli.model", "--private");
    expect(await resolveRunModel("claude_cli")).toBe("from-env");
    expect(warn).toHaveBeenCalledWith(expect.any(String), { key: "audit.claude_cli.model" });
    expect(JSON.stringify(warn.mock.calls)).not.toContain("--private");
  });

  it.each(["--flag", "-x", "[1m]", "a b", "a".repeat(101)])("rejects invalid model %s before writing", async codexModel => {
    const result = await POST(request({ engine: "codex_cli", claudeModel: "opus", codexModel }));
    expect(result.status).toBe(400);
    expect(appSettingsStore.rows.size).toBe(0);
  });

  it("refuses OpenRouter without an instance key", async () => {
    const result = await POST(request({ engine: "openrouter", claudeModel: "sonnet" }));
    expect(result.status).toBe(400);
    expect((await result.json()).error).toContain("OPENROUTER_API_KEY");
    expect(appSettingsStore.rows.size).toBe(0);
  });
});

describe("test the saved model", () => {
  it("uses a single bounded call in an empty temporary directory and removes it", async () => {
    await POST(request({ claudeModel: "opus[1m]" }));
    let contents: string[] | undefined;
    send.mockImplementationOnce(async (_, __, options) => {
      contents = await readdir(options.repoPath);
      return { response: { content: "OK", model: "claude-opus-version" } };
    });
    const result = await probe(request({ engine: "claude_cli" }));
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ model: "claude-opus-version" });
    expect(contents).toEqual([]);
    expect(send).toHaveBeenCalledOnce();
    const options = send.mock.calls[0][2];
    expect(options).toMatchObject({
      model: "opus[1m]", engine: "claude_cli", cliTools: [], cliMaxTurns: 1, cliTimeoutMs: 45_000,
    });
    expect(options.repoPath).not.toBe(process.cwd());
    await expect(stat(options.repoPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not expose or accept arbitrary output as a successful test", async () => {
    send.mockResolvedValueOnce({ response: { content: "Error /private/raw", model: "cli" } });
    const result = await probe(request({ engine: "claude_cli" }));
    expect(result.status).toBe(400);
    expect(await result.text()).not.toContain("/private/raw");
  });

  it("reports the CLI default without inventing a model id", async () => {
    send.mockResolvedValueOnce({ response: { content: "OK\n", model: "codex:default" } });
    const result = await probe(request({ engine: "codex_cli" }));
    expect(await result.json()).toEqual({ model: "Codex default" });
  });

  it("never accepts an API engine, a supplied prompt or a model override", async () => {
    for (const data of [{ engine: "claude_api" }, { engine: "codex_cli", model: "other" },
      { engine: "claude_cli", prompt: "other" }]) {
      expect((await probe(request(data))).status).toBe(400);
    }
    expect(send).not.toHaveBeenCalled();
  });

  it("shares the email test rate limit", async () => {
    vi.stubEnv("RATE_LIMIT_CREDENTIAL_PER_MIN", "7");
    rateLimit.mockResolvedValueOnce(new Response(null, { status: 429 }));
    expect((await probe(request({ engine: "codex_cli" }))).status).toBe(429);
    expect(rateLimit).toHaveBeenCalledWith("admin", "credential", { windowMs: 60_000, maxRequests: 7 });
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    ["codex_cli", new CodexModelRefusedError("/private/raw", "retired"), "Settings"],
    ["claude_cli", new Error("There's an issue with the selected model /private/raw"), "refused"],
    ["codex_cli", new Error("Codex CLI timeout after 45000ms"), "45 seconds"],
    ["claude_cli", new Error("/private/raw"), "server log"],
  ] as const)("reports a safe failure and removes the directory for %s (%#)", async (engine, error, text) => {
    send.mockRejectedValueOnce(error);
    const response = await probe(request({ engine }));
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toContain(text);
    expect(body.error).not.toContain("/private/raw");
    await expect(stat(send.mock.calls[0][2].repoPath)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
