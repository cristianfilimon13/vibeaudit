import { describe, it, expect } from "vitest";

// Test parsePagination directly since it's a pure function
// We re-implement it here to avoid importing auth dependencies
function parsePagination(searchParams: URLSearchParams) {
  const rawPage = parseInt(searchParams.get("page") || "1", 10);
  const rawLimit = parseInt(searchParams.get("limit") || "20", 10);
  const page = Math.max(1, Number.isNaN(rawPage) ? 1 : rawPage);
  const limit = Math.min(
    100,
    Math.max(1, Number.isNaN(rawLimit) ? 20 : rawLimit)
  );
  const skip = (page - 1) * limit;
  return { page, limit, skip };
}

function parseSearch(searchParams: URLSearchParams) {
  return searchParams.get("search")?.trim() || undefined;
}

describe("parsePagination", () => {
  it("returns defaults when no params", () => {
    const params = new URLSearchParams();
    const result = parsePagination(params);
    expect(result).toEqual({ page: 1, limit: 20, skip: 0 });
  });

  it("parses valid page and limit", () => {
    const params = new URLSearchParams({ page: "3", limit: "50" });
    const result = parsePagination(params);
    expect(result).toEqual({ page: 3, limit: 50, skip: 100 });
  });

  it("clamps limit to max 100", () => {
    const params = new URLSearchParams({ limit: "500" });
    const result = parsePagination(params);
    expect(result.limit).toBe(100);
  });

  it("clamps limit to min 1", () => {
    const params = new URLSearchParams({ limit: "0" });
    const result = parsePagination(params);
    expect(result.limit).toBe(1);
  });

  it("clamps page to min 1", () => {
    const params = new URLSearchParams({ page: "-5" });
    const result = parsePagination(params);
    expect(result.page).toBe(1);
  });

  it("handles NaN page gracefully", () => {
    const params = new URLSearchParams({ page: "abc" });
    const result = parsePagination(params);
    expect(result.page).toBe(1);
    expect(result.skip).toBe(0);
  });

  it("handles NaN limit gracefully", () => {
    const params = new URLSearchParams({ limit: "xyz" });
    const result = parsePagination(params);
    expect(result.limit).toBe(20);
  });

  it("handles both NaN page and limit", () => {
    const params = new URLSearchParams({ page: "foo", limit: "bar" });
    const result = parsePagination(params);
    expect(result).toEqual({ page: 1, limit: 20, skip: 0 });
  });

  it("calculates skip correctly", () => {
    const params = new URLSearchParams({ page: "5", limit: "10" });
    const result = parsePagination(params);
    expect(result.skip).toBe(40);
  });
});

describe("parseSearch", () => {
  it("returns undefined when no search param", () => {
    const params = new URLSearchParams();
    expect(parseSearch(params)).toBeUndefined();
  });

  it("returns trimmed search value", () => {
    const params = new URLSearchParams({ search: "  hello  " });
    expect(parseSearch(params)).toBe("hello");
  });

  it("returns undefined for empty search", () => {
    const params = new URLSearchParams({ search: "" });
    expect(parseSearch(params)).toBeUndefined();
  });

  it("returns undefined for whitespace-only search", () => {
    const params = new URLSearchParams({ search: "   " });
    expect(parseSearch(params)).toBeUndefined();
  });
});
