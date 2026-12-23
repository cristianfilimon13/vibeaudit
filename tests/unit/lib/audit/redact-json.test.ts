import { describe, expect, it } from "vitest";
import { redactJsonDeep } from "@/lib/audit/redact-json";

describe("redactJsonDeep", () => {
  it("redacts nested string values while preserving JSON structure and keys", () => {
    const value = {
      "ghp_keyname": {
        command: "export API_KEY=sk-ant-private123",
        nested: ["ghs_installation123", { text: 'quote "ghp_private123"\\path' }],
      },
      number: 42,
      bool: false,
      empty: null,
    };

    expect(redactJsonDeep(value)).toEqual({
      value: {
        "ghp_keyname": {
          command: "export API_KEY=***REDACTED***",
          nested: ["ghs_***REDACTED***", { text: 'quote "ghp_***REDACTED***"\\path' }],
        },
        number: 42,
        bool: false,
        empty: null,
      },
      changed: true,
    });
    expect(value.ghp_keyname.command).toBe("export API_KEY=sk-ant-private123");
  });

  it("preserves arbitrary own JSON keys without changing the object prototype", () => {
    const value = JSON.parse(
      '{"__proto__":{"detail":"ghp_private123"},"constructor":"read","prototype":["safe"]}'
    );
    const result = redactJsonDeep(value);

    expect(result).toEqual({
      value: JSON.parse(
        '{"__proto__":{"detail":"ghp_***REDACTED***"},"constructor":"read","prototype":["safe"]}'
      ),
      changed: true,
    });
    expect(Object.getPrototypeOf(result.value)).toBe(Object.prototype);
    expect(Object.hasOwn(result.value as object, "__proto__")).toBe(true);
    expect(JSON.stringify(result.value)).toContain('"__proto__"');
  });

  it.each([null, undefined, 42, true, "plain text", [], { nested: ["safe", null] }])(
    "reports no redaction for %j",
    (value) => {
      expect(redactJsonDeep(value)).toEqual({ value, changed: false });
    }
  );

  it("redacts a string at the root", () => {
    expect(redactJsonDeep("sk-ant-private123")).toEqual({
      value: "sk-***REDACTED***",
      changed: true,
    });
  });
});
