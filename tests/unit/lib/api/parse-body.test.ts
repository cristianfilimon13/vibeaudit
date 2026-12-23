// @vitest-environment node
import { describe, it, expect, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

import { isJsonContentType, parseBody } from "@/lib/api/helpers";

const JSON_BODY = JSON.stringify({ name: "app" });

// A byte body: a string body would make the request add
// `text/plain;charset=UTF-8` when the header is missing.
function post(contentType: string | null, body: string = JSON_BODY): NextRequest {
  return new NextRequest("http://localhost/api/projects", {
    method: "POST",
    headers: contentType === null ? undefined : { "content-type": contentType },
    body: new TextEncoder().encode(body),
  });
}

describe("isJsonContentType", () => {
  it.each([
    "application/json",
    "application/json; charset=utf-8",
    "Application/JSON",
    "  application/json  ;charset=utf-8",
    "application/json;",
  ])("accepts %j", (value) => {
    expect(isJsonContentType(value)).toBe(true);
  });

  it.each([
    "text/plain; a=application/json",
    "text/plain;charset=UTF-8",
    "application/json-patch+json",
    "application/jsonx",
    "application/x-www-form-urlencoded",
    "multipart/form-data; boundary=application/json",
    "application/json, text/plain",
    "",
  ])("refuses %j", (value) => {
    expect(isJsonContentType(value)).toBe(false);
  });

  it("refuses a missing header", () => {
    expect(isJsonContentType(null)).toBe(false);
  });
});

describe("parseBody", () => {
  it.each(["application/json", "application/json; charset=utf-8", "Application/JSON"])(
    "reads the body sent as %j",
    async (contentType) => {
      const result = await parseBody(post(contentType));

      expect(result).toEqual({ data: { name: "app" } });
    }
  );

  // A CORS-safelisted type (text/plain) reaches the route without a preflight,
  // so a type that only contains `application/json` must not pass.
  it.each([
    "text/plain; a=application/json",
    "application/json-patch+json",
    "application/jsonx",
  ])("refuses %j with 400 and leaves the body unread", async (contentType) => {
    const request = post(contentType);

    const result = await parseBody(request);

    if (!("error" in result)) throw new Error("expected a refusal");
    expect(result.error.status).toBe(400);
    expect(await result.error.json()).toEqual({
      error: "Content-Type must be application/json",
    });
    expect(request.bodyUsed).toBe(false);
  });

  it("refuses a request without a Content-Type header with 400", async () => {
    const request = post(null);
    expect(request.headers.get("content-type")).toBeNull();

    const result = await parseBody(request);

    if (!("error" in result)) throw new Error("expected a refusal");
    expect(result.error.status).toBe(400);
    expect(await result.error.json()).toEqual({
      error: "Content-Type must be application/json",
    });
  });

  it("answers 400 Invalid JSON body for a JSON type with a broken body", async () => {
    const result = await parseBody(post("application/json", "{not json"));

    if (!("error" in result)) throw new Error("expected a refusal");
    expect(result.error.status).toBe(400);
    expect(await result.error.json()).toEqual({ error: "Invalid JSON body" });
  });
});
