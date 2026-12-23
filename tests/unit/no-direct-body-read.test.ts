// @vitest-environment node
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

// Regression guard. parseBody() accepts a body only when the Content-Type
// essence is exactly `application/json`. A cross-site form can send
// `text/plain` with no preflight, so a route that reads the body itself skips
// that check. No API route reads the request body directly, with two
// exceptions:
// - the GitHub webhook verifies the HMAC signature on the raw text;
// - rescan takes an optional body and applies the same rule through
//   isJsonContentType() when the body is not empty.

const ROOT = resolve(__dirname, "../..");
const API_DIR = join(ROOT, "src", "app", "api");
const WEBHOOK = "src/app/api/webhooks/github/route.ts";
const RESCAN = "src/app/api/runs/[id]/rescan/route.ts";
// One entry per allowed read, sorted.
const ALLOWED_DIRECT_READS = [RESCAN, WEBHOOK];

// `request.` or `req.` (also with the `_` prefix of an unused parameter, and
// through `.clone()`), then a body reader. Spaces and line breaks around the
// dots are allowed.
const DIRECT_BODY_READ =
  /(?<![\w$])_?(?:request|req)\s*\??\.\s*(?:clone\s*\(\s*\)\s*\??\.\s*)?(?:json|text|formData|arrayBuffer|blob)\s*\(/g;

function lineAt(source: string, index: number): number {
  return source.slice(0, index).split("\n").length;
}

// The line of each direct body read in `source`.
function findDirectBodyReads(source: string): number[] {
  return [...source.matchAll(DIRECT_BODY_READ)].map((match) =>
    lineAt(source, match.index)
  );
}

function collectRoutes(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectRoutes(full));
    } else if (entry.name === "route.ts") {
      files.push(full);
    }
  }
  return files;
}

function repoPath(file: string): string {
  return relative(ROOT, file).split("\\").join("/");
}

describe("no direct request body read in API routes", () => {
  const routes = collectRoutes(API_DIR);
  const reads = routes.flatMap((file) =>
    findDirectBodyReads(readFileSync(file, "utf8")).map((line) => ({
      file: repoPath(file),
      line,
    }))
  );

  // A broken walk finds too few routes, and the scan below passes on nothing.
  it("scans every route under src/app/api", () => {
    expect(routes.length).toBeGreaterThanOrEqual(60);
    expect(routes.map(repoPath)).toEqual(
      expect.arrayContaining(ALLOWED_DIRECT_READS)
    );
  });

  it("reads the body through parseBody() everywhere except the two allowed routes", () => {
    const offenders = reads
      .filter((read) => !ALLOWED_DIRECT_READS.includes(read.file))
      .map((read) => `${read.file}:${read.line}`);

    expect(
      offenders,
      `Read the body with parseBody() (src/lib/api/helpers.ts):\n${offenders.join("\n")}`
    ).toEqual([]);
  });

  // Positive control: the scan finds exactly the two allowed reads. A missing
  // one means the pattern is broken or the exception is no longer needed.
  it("finds exactly the webhook read and the rescan read", () => {
    expect(reads.map((read) => read.file).sort()).toEqual(ALLOWED_DIRECT_READS);
  });

  it("checks the rescan body with isJsonContentType()", () => {
    const file = join(ROOT, RESCAN);
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, "utf8")).toContain("isJsonContentType(");
  });
});

describe("the pattern", () => {
  const count = (source: string) => findDirectBodyReads(source).length;

  it.each([
    ["request.json()", "const body = await request.json();"],
    ["request.text()", "const raw = await request.text();"],
    ["request.formData()", "const form = await request.formData();"],
    ["request.arrayBuffer()", "const buf = await request.arrayBuffer();"],
    ["request.blob()", "const blob = await request.blob();"],
    ["req.json()", "const body = await req.json();"],
    ["_request.json()", "const body = await _request.json();"],
    ["_req.text()", "const raw = await _req.text();"],
    ["a read split over lines", "const body = await request\n  .json();"],
    ["a read with spaces", "const body = await request . json ( );"],
    ["an optional chain", "const body = await request?.json();"],
    ["a read through clone()", "const body = await request.clone().json();"],
  ])("matches %s", (_name, source) => {
    expect(count(source)).toBe(1);
  });

  it("reports the line of each read", () => {
    expect(
      findDirectBodyReads(
        "export async function POST(request: Request) {\n  const a = await request.text();\n  const b = await req.json();\n}"
      )
    ).toEqual([2, 3]);
  });

  it.each([
    ["parseBody()", "const parsed = await parseBody(request, schema);"],
    ["a header read", 'const type = request.headers.get("content-type");'],
    ["a response body", "const data = await response.json();"],
    ["a JSON response", "return NextResponse.json({ ok: true });"],
    ["a fetch result", "const data = await fetch(url).then((r) => r.json());"],
    ["another identifier that ends in req", "const data = await upstreamreq.json();"],
    ["a property that starts with json", "const data = request.jsonBody;"],
  ])("leaves %s alone", (_name, source) => {
    expect(count(source)).toBe(0);
  });
});
