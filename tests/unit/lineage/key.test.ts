import { describe, it, expect } from "vitest";
import { computeLineageKey, normalizePath, normalizeTitle } from "@/lib/audit/lineage/key";

describe("normalizeTitle", () => {
  it("lowercases, collapses non-alphanumerics, trims", () => {
    expect(normalizeTitle("  Missing  Input-Validation!! ")).toBe("missing input validation");
  });
});

describe("normalizePath", () => {
  it("strips leading ./ and / and normalizes separators", () => {
    expect(normalizePath("./src/app/page.tsx")).toBe("src/app/page.tsx");
    expect(normalizePath("/src/app/page.tsx")).toBe("src/app/page.tsx");
    expect(normalizePath("src\\app\\page.tsx")).toBe("src/app/page.tsx");
  });
});

describe("computeLineageKey", () => {
  it("returns a 64-char hex digest", () => {
    const key = computeLineageKey({ domain: "SECURITY", filePath: "src/a.ts", title: "SQL injection" });
    expect(key).toMatch(/^[a-f0-9]{64}$/);
  });

  it("is stable across line-number changes (line number is not part of the key)", () => {
    const a = computeLineageKey({ domain: "SECURITY", filePath: "src/a.ts", title: "SQL injection" });
    const b = computeLineageKey({ domain: "SECURITY", filePath: "src/a.ts", title: "SQL injection" });
    expect(a).toBe(b);
  });

  it("ignores title casing/punctuation drift", () => {
    const a = computeLineageKey({ domain: "SECURITY", filePath: "src/a.ts", title: "SQL Injection!" });
    const b = computeLineageKey({ domain: "SECURITY", filePath: "src/a.ts", title: "sql   injection" });
    expect(a).toBe(b);
  });

  it("ignores path leading markers/separators", () => {
    const a = computeLineageKey({ domain: "SECURITY", filePath: "./src/a.ts", title: "x" });
    const b = computeLineageKey({ domain: "SECURITY", filePath: "src/a.ts", title: "x" });
    expect(a).toBe(b);
  });

  it("same generic title in a different file → different key", () => {
    const a = computeLineageKey({ domain: "SECURITY", filePath: "src/a.ts", title: "Missing input validation" });
    const b = computeLineageKey({ domain: "SECURITY", filePath: "src/b.ts", title: "Missing input validation" });
    expect(a).not.toBe(b);
  });

  it("different domain → different key", () => {
    const a = computeLineageKey({ domain: "SECURITY", filePath: "src/a.ts", title: "x" });
    const b = computeLineageKey({ domain: "PERFORMANCE", filePath: "src/a.ts", title: "x" });
    expect(a).not.toBe(b);
  });

  it("no filePath → keys on domain+title only (null and undefined equivalent)", () => {
    const noPath = computeLineageKey({ domain: "ARCHITECTURE", title: "God object" });
    const nullPath = computeLineageKey({ domain: "ARCHITECTURE", filePath: null, title: "God object" });
    expect(noPath).toBe(nullPath);
  });

  it("architectural (no filePath) differs from same title with a filePath", () => {
    const noPath = computeLineageKey({ domain: "ARCHITECTURE", title: "God object" });
    const withPath = computeLineageKey({ domain: "ARCHITECTURE", filePath: "src/a.ts", title: "God object" });
    expect(noPath).not.toBe(withPath);
  });
});
