import { describe, expect, it } from "vitest";

import { anthropicApiKeySchema, githubTokenSchema } from "@/lib/schemas/user";

// A credential is sent to GitHub or Anthropic in an HTTP header. Only
// printable ASCII is safe there, so any other character is refused at save
// time. Each one sits in the middle of the value: `.trim()` would drop a
// leading or trailing tab before the check runs.
const NON_PRINTABLE = [
  { name: "a non-ASCII letter (é)", char: "é" },
  { name: "a NUL byte", char: "\u0000" },
  { name: "a zero-width space", char: "​" },
  { name: "a tab", char: "\t" },
];

const GITHUB_TOKEN = "ghp_" + "a".repeat(40);
const ANTHROPIC_KEY = "sk-ant-" + "a".repeat(40);

function withCharInMiddle(value: string, char: string) {
  const middle = Math.floor(value.length / 2);
  return value.slice(0, middle) + char + value.slice(middle);
}

describe("githubTokenSchema printable ASCII", () => {
  it("accepts a plain ASCII token", () => {
    expect(githubTokenSchema.safeParse({ token: GITHUB_TOKEN }).success).toBe(true);
    expect(
      githubTokenSchema.safeParse({ token: "github_pat_" + "A1b2_".repeat(12) }).success
    ).toBe(true);
  });

  it.each(NON_PRINTABLE)("refuses $name", ({ char }) => {
    const result = githubTokenSchema.safeParse({
      token: withCharInMiddle(GITHUB_TOKEN, char),
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.message)).toContain(
      "GitHub token can only contain printable ASCII characters"
    );
  });
});

describe("anthropicApiKeySchema printable ASCII", () => {
  it("accepts a plain ASCII key", () => {
    expect(anthropicApiKeySchema.safeParse({ apiKey: ANTHROPIC_KEY }).success).toBe(true);
    expect(
      anthropicApiKeySchema.safeParse({ apiKey: "sk-ant-api03-" + "Ab9-_".repeat(10) })
        .success
    ).toBe(true);
  });

  it.each(NON_PRINTABLE)("refuses $name", ({ char }) => {
    const result = anthropicApiKeySchema.safeParse({
      apiKey: withCharInMiddle(ANTHROPIC_KEY, char),
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.message)).toContain(
      "Anthropic API key can only contain printable ASCII characters"
    );
  });
});
