import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getSourceCodeUrl, UPSTREAM_SOURCE_URL } from "@/lib/source-url";

describe("getSourceCodeUrl", () => {
  const original = process.env.SOURCE_CODE_URL;

  beforeEach(() => {
    delete process.env.SOURCE_CODE_URL;
  });

  afterEach(() => {
    if (original === undefined) delete process.env.SOURCE_CODE_URL;
    else process.env.SOURCE_CODE_URL = original;
  });

  it("points at the public upstream repo by default", () => {
    expect(UPSTREAM_SOURCE_URL).toBe(
      "https://github.com/cristianfilimon13/vibeaudit"
    );
    expect(getSourceCodeUrl()).toBe(UPSTREAM_SOURCE_URL);
  });

  it("uses SOURCE_CODE_URL when the operator sets it", () => {
    process.env.SOURCE_CODE_URL = "https://example.com/fork";

    expect(getSourceCodeUrl()).toBe("https://example.com/fork");
  });

  it("falls back to upstream when SOURCE_CODE_URL is blank", () => {
    process.env.SOURCE_CODE_URL = "  ";

    expect(getSourceCodeUrl()).toBe(UPSTREAM_SOURCE_URL);
  });

  it("rejects a SOURCE_CODE_URL that is not a URL", () => {
    process.env.SOURCE_CODE_URL = "not a url";

    expect(() => getSourceCodeUrl()).toThrow(
      "SOURCE_CODE_URL must be a valid URL"
    );
  });
});
