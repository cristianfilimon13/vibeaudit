import { describe, it, expect, vi, beforeEach } from "vitest";

const mockFindUnique = vi.hoisted(() => vi.fn());
const mockUpsert = vi.hoisted(() => vi.fn());

vi.mock("@/lib/logger", () => ({
  log: {
    warn: vi.fn(),
  },
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    appSetting: {
      findUnique: mockFindUnique,
      upsert: mockUpsert,
    },
  },
}));

import {
  AUDIT_ENGINE_SETTING_KEY,
  getAuditBackendStatus,
  getPersistedAuditBackend,
  normalizeAuditEngine,
  resolveAuditBackend,
  setPersistedAuditBackend,
} from "@/lib/audit/backend";

describe("audit backend resolver", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.AUDIT_USE_CLI;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.OPENROUTER_API_KEY;
    mockFindUnique.mockResolvedValue(null);
    mockUpsert.mockResolvedValue({});
  });

  it("uses persisted database setting before environment fallback", async () => {
    process.env.AUDIT_USE_CLI = "false";
    process.env.ANTHROPIC_API_KEY = "test-key";
    mockFindUnique.mockResolvedValue({ value: "cli" });

    await expect(resolveAuditBackend()).resolves.toEqual({
      engine: "claude_cli",
      backend: "claude_cli",
      source: "database",
    });
  });

  it("auto-default is CLI even when API key exists (SDK is opt-in only)", async () => {
    // Previous behavior auto-picked SDK whenever ANTHROPIC_API_KEY was set —
    // that silently billed devs who had a key in .env but expected CLI.
    // SDK now requires AUDIT_USE_CLI=false, a persisted setting, or a per-run
    // preferredEngine.
    process.env.ANTHROPIC_API_KEY = "test-key";

    await expect(resolveAuditBackend()).resolves.toEqual({
      engine: "claude_cli",
      backend: "claude_cli",
      source: "auto",
    });
  });

  it("auto-default is CLI when no API key exists", async () => {
    await expect(resolveAuditBackend()).resolves.toEqual({
      engine: "claude_cli",
      backend: "claude_cli",
      source: "auto",
    });
  });

  it("AUDIT_USE_CLI=false explicitly opts into SDK", async () => {
    process.env.AUDIT_USE_CLI = "false";
    process.env.ANTHROPIC_API_KEY = "test-key";

    await expect(resolveAuditBackend()).resolves.toEqual({
      engine: "claude_sdk",
      backend: "claude_sdk",
      source: "environment",
    });
  });

  it("rejects explicit API selection when ANTHROPIC_API_KEY is missing", async () => {
    process.env.AUDIT_USE_CLI = "false";

    await expect(resolveAuditBackend()).rejects.toThrow(
      "Claude API/SDK engine selected but ANTHROPIC_API_KEY is missing"
    );
  });

  it("normalizes openrouter", () => {
    expect(normalizeAuditEngine("openrouter")).toBe("openrouter");
  });

  it("rejects explicit openrouter selection when OPENROUTER_API_KEY is missing", async () => {
    await expect(resolveAuditBackend("openrouter")).rejects.toThrow(
      "OpenRouter engine selected but OPENROUTER_API_KEY is missing"
    );
  });

  // allowMissingApiKey means "the project brings its own Anthropic key" (every
  // caller passes useByok). A BYOK key never pays for OpenRouter, so the
  // OpenRouter key stays required.
  it("still requires OPENROUTER_API_KEY when the Anthropic key may be missing (BYOK)", async () => {
    await expect(
      resolveAuditBackend("openrouter", { allowMissingApiKey: true })
    ).rejects.toThrow("OpenRouter engine selected but OPENROUTER_API_KEY is missing");
  });

  it("lets a BYOK project resolve an Anthropic key engine without ANTHROPIC_API_KEY", async () => {
    await expect(
      resolveAuditBackend("claude_api", { allowMissingApiKey: true })
    ).resolves.toEqual({
      engine: "claude_api",
      backend: "claude_api",
      source: "database",
    });
  });

  it("accepts explicit openrouter selection when OPENROUTER_API_KEY is set", async () => {
    process.env.OPENROUTER_API_KEY = "or-test-key";

    await expect(resolveAuditBackend("openrouter")).resolves.toEqual({
      engine: "openrouter",
      backend: "openrouter",
      source: "database",
    });
  });

  it("reports unavailable status instead of throwing for admin health", async () => {
    mockFindUnique.mockResolvedValue({ value: "api" });

    await expect(getAuditBackendStatus()).resolves.toEqual({
      engine: "claude_api",
      backend: "claude_api",
      source: "database",
      available: false,
      error: "Claude API/SDK engine selected but ANTHROPIC_API_KEY is missing.",
    });
  });

  it("reports unavailable status for persisted openrouter without key", async () => {
    mockFindUnique.mockResolvedValue({ value: "openrouter" });

    await expect(getAuditBackendStatus()).resolves.toEqual({
      engine: "openrouter",
      backend: "openrouter",
      source: "database",
      available: false,
      error: "OpenRouter engine selected but OPENROUTER_API_KEY is missing.",
    });
  });

  it("persists backend setting in app settings", async () => {
    await setPersistedAuditBackend("codex_cli");

    expect(mockUpsert).toHaveBeenCalledWith({
      where: { key: AUDIT_ENGINE_SETTING_KEY },
      update: { value: "codex_cli" },
      create: { key: AUDIT_ENGINE_SETTING_KEY, value: "codex_cli" },
    });
  });

  it("reads the persisted engine with one findUnique on the engine setting key", async () => {
    mockFindUnique.mockResolvedValue({ value: "codex_cli" });

    await expect(getPersistedAuditBackend()).resolves.toBe("codex_cli");
    expect(mockFindUnique).toHaveBeenCalledTimes(1);
    expect(mockFindUnique).toHaveBeenCalledWith({
      where: { key: AUDIT_ENGINE_SETTING_KEY },
      select: { value: true },
    });
  });

  it("returns null when no engine setting row exists", async () => {
    mockFindUnique.mockResolvedValue(null);

    await expect(getPersistedAuditBackend()).resolves.toBeNull();
  });

  it("uses a preferred per-run engine before persisted settings", async () => {
    process.env.ANTHROPIC_API_KEY = "test-key";
    mockFindUnique.mockResolvedValue({ value: "claude_api" });

    await expect(resolveAuditBackend("codex_cli")).resolves.toEqual({
      engine: "codex_cli",
      backend: "codex_cli",
      source: "database",
    });
    expect(mockFindUnique).not.toHaveBeenCalled();
  });

  it("normalizes legacy preferred backend values", async () => {
    process.env.ANTHROPIC_API_KEY = "test-key";

    await expect(resolveAuditBackend("api")).resolves.toEqual({
      engine: "claude_api",
      backend: "claude_api",
      source: "database",
    });
    await expect(resolveAuditBackend("sdk")).resolves.toEqual({
      engine: "claude_sdk",
      backend: "claude_sdk",
      source: "database",
    });
    await expect(resolveAuditBackend("cli")).resolves.toEqual({
      engine: "claude_cli",
      backend: "claude_cli",
      source: "database",
    });
  });
});
