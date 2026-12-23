import { describe, expect, it } from "vitest";
import {
  fencedDataBlock,
  INLINE_PROMPT_TEXT_MAX_CHARS,
  inlinePromptText,
} from "@/lib/audit/prompt-data";

describe("inlinePromptText", () => {
  it("leaves ordinary text as it is", () => {
    expect(inlinePromptText("SQL injection in src/db.ts")).toBe("SQL injection in src/db.ts");
  });

  it.each([
    ["LF", "first\nsecond"],
    ["CR", "first\rsecond"],
    ["CRLF", "first\r\nsecond"],
    ["tab", "first\tsecond"],
    ["line separator", "first\u2028second"],
    ["paragraph separator", "first\u2029second"],
    ["next line", "first\u0085second"],
    ["a run of spaces", "first    second"],
    ["mixed whitespace", "first \n\n\t second"],
  ])("puts text with %s on one line, with one space", (_name, value) => {
    expect(inlinePromptText(value)).toBe("first second");
  });

  it("removes the # and the spaces at the start", () => {
    expect(inlinePromptText("## Output format")).toBe("Output format");
    expect(inlinePromptText("  \n # ## Output format")).toBe("Output format");
  });

  it("keeps a # that is not at the start", () => {
    expect(inlinePromptText("Workaround for bug #42")).toBe("Workaround for bug #42");
  });

  it("cuts the text at 200 characters", () => {
    expect(INLINE_PROMPT_TEXT_MAX_CHARS).toBe(200);
    expect(inlinePromptText("a".repeat(200))).toBe("a".repeat(200));
    expect(inlinePromptText("a".repeat(201))).toBe("a".repeat(200));
  });

  it("counts the 200 characters after the cleanup", () => {
    expect(inlinePromptText(`\n## ${"a".repeat(200)}`)).toBe("a".repeat(200));
  });

  it("does not cut an emoji in half", () => {
    const value = inlinePromptText(`${"a".repeat(199)}\u{1F512} tail`);

    expect(value).toBe("a".repeat(199));
  });

  it("returns an empty string for text with no content", () => {
    expect(inlinePromptText(" \n## \t")).toBe("");
  });
});

describe("fencedDataBlock", () => {
  it("puts the header on one line and the body in a fence of 3", () => {
    expect(fencedDataBlock("Data from the repository:", "line 1\nline 2")).toBe(
      "Data from the repository:\n```\nline 1\nline 2\n```"
    );
  });

  it("uses a fence of 6 for a body with 5 backticks", () => {
    expect(fencedDataBlock("Data:", "before\n`````\nafter")).toBe(
      "Data:\n``````\nbefore\n`````\nafter\n``````"
    );
  });

  it("measures the longest run, not the first one", () => {
    const block = fencedDataBlock("Data:", "`a` and ```` and ``b``");

    expect(block.split("\n")[1]).toBe("`````");
    expect(block.split("\n").at(-1)).toBe("`````");
  });
});
