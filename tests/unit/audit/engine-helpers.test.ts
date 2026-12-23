import { describe, it, expect } from "vitest";

import {
  isAnthropicKeyEngine,
  isCliEngine,
  isOpenRouterEngine,
  isPlatformBilledEngine,
} from "@/lib/audit/engine-helpers";

describe("engine-helpers", () => {
  describe("isAnthropicKeyEngine", () => {
    it("is true for claude_api and claude_sdk", () => {
      expect(isAnthropicKeyEngine("claude_api")).toBe(true);
      expect(isAnthropicKeyEngine("claude_sdk")).toBe(true);
    });

    it("is false for CLI engines", () => {
      expect(isAnthropicKeyEngine("claude_cli")).toBe(false);
      expect(isAnthropicKeyEngine("codex_cli")).toBe(false);
      expect(isAnthropicKeyEngine("openrouter")).toBe(false);
    });

    it("is false for null / undefined", () => {
      expect(isAnthropicKeyEngine(null)).toBe(false);
      expect(isAnthropicKeyEngine(undefined)).toBe(false);
    });
  });

  describe("isCliEngine", () => {
    it("is true for claude_cli and codex_cli", () => {
      expect(isCliEngine("claude_cli")).toBe(true);
      expect(isCliEngine("codex_cli")).toBe(true);
    });

    it("is false for Anthropic-key engines", () => {
      expect(isCliEngine("claude_api")).toBe(false);
      expect(isCliEngine("claude_sdk")).toBe(false);
      expect(isCliEngine("openrouter")).toBe(false);
    });

    it("is false for null / undefined", () => {
      expect(isCliEngine(null)).toBe(false);
      expect(isCliEngine(undefined)).toBe(false);
    });
  });

  describe("isOpenRouterEngine", () => {
    it("is true only for openrouter", () => {
      expect(isOpenRouterEngine("openrouter")).toBe(true);
      expect(isOpenRouterEngine("claude_sdk")).toBe(false);
      expect(isOpenRouterEngine("claude_api")).toBe(false);
      expect(isOpenRouterEngine("claude_cli")).toBe(false);
      expect(isOpenRouterEngine("codex_cli")).toBe(false);
    });
  });

  describe("isPlatformBilledEngine", () => {
    it("includes anthropic engines and openrouter, but not CLI engines", () => {
      expect(isPlatformBilledEngine("claude_api")).toBe(true);
      expect(isPlatformBilledEngine("claude_sdk")).toBe(true);
      expect(isPlatformBilledEngine("openrouter")).toBe(true);
      expect(isPlatformBilledEngine("claude_cli")).toBe(false);
      expect(isPlatformBilledEngine("codex_cli")).toBe(false);
    });
  });
});
