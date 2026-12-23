// @vitest-environment node
/** The element key: stable across line moves. */
import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import { computeElementKey, symbolFromMetavars } from "@/lib/checklist/element-key";

describe("computeElementKey", () => {
  it("is sha256(normalizePath(file) + '#' + symbol), 64 hex", () => {
    const key = computeElementKey({ filePath: "./src\\app\\route.ts", symbol: "GET", firstLine: "ignored" });
    expect(key).toBe(createHash("sha256").update("src/app/route.ts#GET").digest("hex"));
    expect(key).toMatch(/^[0-9a-f]{64}$/);
  });

  it("keeps the same key when the element moves to other lines", () => {
    const before = "export async function GET(req: Request) {\n  return ok();\n}\n";
    const after = `// a new header comment\n\n${before}`;
    const firstLineOf = (text: string, line: number) => text.split("\n")[line - 1];

    const bySymbol = (text: string, line: number) =>
      computeElementKey({ filePath: "src/app/route.ts", symbol: "GET", firstLine: firstLineOf(text, line) });
    expect(bySymbol(before, 1)).toBe(bySymbol(after, 3));

    const byLine = (text: string, line: number) =>
      computeElementKey({ filePath: "src/app/route.ts", symbol: null, firstLine: firstLineOf(text, line) });
    expect(byLine(before, 1)).toBe(byLine(after, 3));
  });

  it("anchors on the first line, whitespace-collapsed and cut at 120 chars, without a symbol", () => {
    const long = `  const   x =\t${"a".repeat(200)}`;
    const anchor = `const x = ${"a".repeat(200)}`.slice(0, 120);
    expect(computeElementKey({ filePath: "a.ts", symbol: null, firstLine: long })).toBe(
      createHash("sha256").update(`a.ts#${anchor}`).digest("hex")
    );
    expect(computeElementKey({ filePath: "a.ts", symbol: "  ", firstLine: long })).toBe(
      computeElementKey({ filePath: "a.ts", symbol: null, firstLine: long })
    );
  });

  it("differs per file and per anchor", () => {
    const a = computeElementKey({ filePath: "a.ts", symbol: "GET", firstLine: "" });
    expect(computeElementKey({ filePath: "b.ts", symbol: "GET", firstLine: "" })).not.toBe(a);
    expect(computeElementKey({ filePath: "a.ts", symbol: "POST", firstLine: "" })).not.toBe(a);
  });
});

describe("symbolFromMetavars", () => {
  it("prefers $FUNC, then $NAME, else null", () => {
    expect(symbolFromMetavars({ $FUNC: "GET", $NAME: "x" })).toBe("GET");
    expect(symbolFromMetavars({ $NAME: "handler" })).toBe("handler");
    expect(symbolFromMetavars({ $X: "y" })).toBeNull();
  });
});
