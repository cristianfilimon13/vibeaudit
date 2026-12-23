import {
  AUDIT_ENGINES,
  type AuditEngine,
  isAnthropicKeyEngine,
  isCliEngine,
} from "@/lib/audit/engine-helpers";
import { describe, expect, it } from "vitest";

type CredentialPath =
  | "managed_platform_key"
  | "user_byok_key"
  | "user_cli_subscription";

function credentialPath(engine: AuditEngine, useByok: boolean): CredentialPath {
  if (isCliEngine(engine)) return "user_cli_subscription";
  if (isAnthropicKeyEngine(engine) && useByok) return "user_byok_key";
  return "managed_platform_key";
}

describe("business rule: BYOK eligibility matrix", () => {
  it("keeps the documented engine set complete", () => {
    expect(AUDIT_ENGINES).toEqual([
      "claude_sdk",
      "claude_api",
      "claude_cli",
      "codex_cli",
      "openrouter",
    ]);
  });

  it.each([
    ["claude_sdk", "managed_platform_key", "user_byok_key"],
    ["claude_api", "managed_platform_key", "user_byok_key"],
    ["claude_cli", "user_cli_subscription", "user_cli_subscription"],
    ["codex_cli", "user_cli_subscription", "user_cli_subscription"],
    // openrouter is platform-billed (managed key) and BYOK is out of
    // scope, so it routes to the managed platform key regardless of useByok.
    ["openrouter", "managed_platform_key", "managed_platform_key"],
  ] as const)(
    "routes %s through the expected credential path",
    (engine, managedPath, byokPath) => {
      expect(credentialPath(engine, false)).toBe(managedPath);
      expect(credentialPath(engine, true)).toBe(byokPath);
    }
  );
});
