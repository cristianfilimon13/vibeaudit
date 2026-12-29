import { describe, it, expect } from "vitest";
import {
  AUDIT_ENGINE_DISPLAY_LABELS,
  formatAuditEngineLabel,
  type AuditEngineKey,
} from "@/lib/audit/engine-labels";
import { ENGINE_LABELS } from "@/components/projects/engine-selector-admin";
import { AUDIT_ENGINE_LABELS } from "@/lib/audit/backend";

describe("audit engine display labels (MED-4 / MIN-8)", () => {
  it("labels claude_sdk as the legacy loop, never the misleading 'Claude SDK (tool-use)'", () => {
    expect(AUDIT_ENGINE_DISPLAY_LABELS.claude_sdk).toBe("Legacy Messages Tool Loop");
    for (const label of Object.values(AUDIT_ENGINE_DISPLAY_LABELS)) {
      expect(label).not.toMatch(/tool-use/i);
      expect(label).not.toBe("Claude SDK (tool-use)");
    }
  });

  it("is the single source of truth — selector and backend maps both alias it", () => {
    // Same object reference: no parallel copies that can drift.
    expect(ENGINE_LABELS).toBe(AUDIT_ENGINE_DISPLAY_LABELS);
    expect(AUDIT_ENGINE_LABELS).toBe(AUDIT_ENGINE_DISPLAY_LABELS);
  });

  it("covers every engine key", () => {
    const keys: AuditEngineKey[] = [
      "claude_sdk",
      "claude_api",
      "claude_cli",
      "codex_cli",
      "openrouter",
    ];
    for (const key of keys) {
      expect(AUDIT_ENGINE_DISPLAY_LABELS[key]).toBeTruthy();
    }
  });

  it("formats the exact OpenRouter model label for history/detail surfaces", () => {
    expect(formatAuditEngineLabel("openrouter", "xiaomi/mimo-v2.5-pro")).toBe(
      "OpenRouter · MiMo V2.5 Pro"
    );
    expect(formatAuditEngineLabel("claude_cli")).toBe("Claude CLI");
    expect(formatAuditEngineLabel("claude_cli", "opus[1m]")).toBe("Claude CLI · opus[1m]");
    expect(formatAuditEngineLabel("codex_cli", "@default")).toBe("Codex CLI · Codex default");
    expect(formatAuditEngineLabel("codex_cli", "gpt-x")).toBe("Codex CLI · gpt-x");
  });
});
