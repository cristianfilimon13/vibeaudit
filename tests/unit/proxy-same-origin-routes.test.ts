// @vitest-environment node
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// Regression guard. Every route file under src/app/api with a state-changing
// handler goes through proxy() with a session cookie: from the instance origin
// it is not refused, from another origin it gets 403 ORIGIN_MISMATCH, except
// for the exempt Auth.js actions and the webhook. The table comes from the file
// system, so a new route is in it the day it is added.

vi.mock("@/lib/rate-limit", () => {
  const store = new Map<string, { count: number; resetAt: number }>();
  return {
    redisRateLimit: async (
      key: string,
      opts: { windowMs: number; maxRequests: number }
    ) => {
      const now = Date.now();
      const entry = store.get(key);
      if (!entry || entry.resetAt <= now) {
        store.set(key, { count: 1, resetAt: now + opts.windowMs });
        return { limited: false, retryAfterMs: 0 };
      }
      entry.count += 1;
      if (entry.count > opts.maxRequests) {
        return { limited: true, retryAfterMs: entry.resetAt - now };
      }
      return { limited: false, retryAfterMs: 0 };
    },
  };
});

vi.mock("@/lib/logger", () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { ORIGIN_CHECK_EXEMPT_PREFIXES } from "@/lib/public-surfaces";
import { proxy } from "@/proxy";

const API_DIR = path.resolve(__dirname, "../../src/app/api");
const STATE_CHANGING = ["POST", "PUT", "PATCH", "DELETE"] as const;
const INSTANCE_ORIGIN = "https://audit.example.test";
const OTHER_ORIGIN = "https://evil.example";

// A catch-all segment serves many paths; these are the ones a browser sends a
// state-changing request to. Auth.js posts to its signin, signout, callback and
// session actions.
const CATCH_ALL_PATHS: Record<string, string[]> = {
  "auth/[...nextauth]": [
    "/api/auth/signin/github",
    "/api/auth/signout",
    "/api/auth/callback/github",
    "/api/auth/session",
  ],
};

// The paths the rule lets through from any origin, written out here so a
// broken exemption matcher cannot also change what this test expects.
const EXEMPT_PATHS = new Set([
  "/api/webhooks/github",
  "/api/auth/signin/github",
  "/api/auth/signout",
  "/api/auth/callback/github",
  "/api/auth/session",
]);

function exportedNames(file: string): Set<string> {
  const source = ts.createSourceFile(
    file,
    readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  );
  const names = new Set<string>();
  for (const statement of source.statements) {
    const exported =
      ts.canHaveModifiers(statement) &&
      (ts.getModifiers(statement) ?? []).some(
        (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword
      );
    if (ts.isFunctionDeclaration(statement) && exported && statement.name) {
      names.add(statement.name.text);
    }
    if (ts.isVariableStatement(statement) && exported) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name)) names.add(declaration.name.text);
        if (ts.isObjectBindingPattern(declaration.name)) {
          for (const element of declaration.name.elements) {
            if (ts.isIdentifier(element.name)) names.add(element.name.text);
          }
        }
      }
    }
    if (
      ts.isExportDeclaration(statement) &&
      statement.exportClause &&
      ts.isNamedExports(statement.exportClause)
    ) {
      for (const element of statement.exportClause.elements) names.add(element.name.text);
    }
  }
  return names;
}

function requestPaths(file: string): string[] {
  const segments = path
    .relative(API_DIR, path.dirname(file))
    .split(path.sep)
    .filter((segment) => segment !== "" && !/^\(.+\)$/.test(segment));
  const catchAll = segments.findIndex((segment) => /^\[\[?\.\.\./.test(segment));
  if (catchAll !== -1) {
    const key = segments.slice(0, catchAll + 1).join("/");
    const paths = CATCH_ALL_PATHS[key];
    if (!paths) {
      throw new Error(`${file}: add the paths of its catch-all segment to CATCH_ALL_PATHS`);
    }
    return paths;
  }
  const fixed = segments.map((segment) => (segment.startsWith("[") ? "x" : segment));
  return [`/api/${fixed.join("/")}`.replace(/\/$/, "")];
}

const routeFiles = readdirSync(API_DIR, { recursive: true, encoding: "utf8" })
  .filter((entry) => path.basename(entry) === "route.ts")
  .map((entry) => path.join(API_DIR, entry))
  .filter((file) => {
    const names = exportedNames(file);
    return STATE_CHANGING.some((method) => names.has(method));
  });

const cases = routeFiles.flatMap((file) => {
  const names = exportedNames(file);
  return requestPaths(file).flatMap((pathname) =>
    STATE_CHANGING.filter((method) => names.has(method)).map((method) => ({
      method,
      pathname,
      exempt: EXEMPT_PATHS.has(pathname),
    }))
  );
});

// One client IP per request: the per-IP rate limits must not answer first.
let requestCount = 0;
function stateChangingRequest(method: string, pathname: string, origin: string): NextRequest {
  requestCount += 1;
  return new NextRequest(`${INSTANCE_ORIGIN}${pathname}`, {
    method,
    headers: {
      cookie: "__Host-vibeaudit.session-token=jwt",
      origin,
      "x-forwarded-for": `10.${Math.floor(requestCount / 250) % 250}.${requestCount % 250}.7`,
    },
  });
}

async function refusedForOrigin(response: Response | undefined): Promise<boolean> {
  if (response?.status !== 403) return false;
  const body = (await response.json()) as { error?: unknown };
  return body.error === "ORIGIN_MISMATCH";
}

beforeAll(() => {
  vi.stubEnv("AUTH_URL", INSTANCE_ORIGIN);
  vi.stubEnv("NEXT_PUBLIC_APP_URL", undefined);
});

afterAll(() => {
  vi.unstubAllEnvs();
});

describe("same-origin rule on every state-changing route", () => {
  it("finds the route files (a broken scan finds too few)", () => {
    expect(routeFiles.length).toBeGreaterThanOrEqual(39);
  });

  it("exempts exactly the webhooks and the Auth.js actions", () => {
    expect(ORIGIN_CHECK_EXEMPT_PREFIXES).toEqual([
      "/api/webhooks",
      "/api/auth/signin",
      "/api/auth/signout",
      "/api/auth/callback",
      "/api/auth/session",
    ]);
  });

  it("covers every exempt path through a real route file", () => {
    expect(new Set(cases.filter((c) => c.exempt).map((c) => c.pathname))).toEqual(EXEMPT_PATHS);
  });

  it.each(cases)("$method $pathname from the instance origin is not refused", async ({ method, pathname }) => {
    const response = await proxy(stateChangingRequest(method, pathname, INSTANCE_ORIGIN));

    expect(await refusedForOrigin(response)).toBe(false);
  });

  it.each(cases)("$method $pathname from another origin: refused unless exempt", async ({ method, pathname, exempt }) => {
    const response = await proxy(stateChangingRequest(method, pathname, OTHER_ORIGIN));

    expect(await refusedForOrigin(response)).toBe(!exempt);
  });
});
