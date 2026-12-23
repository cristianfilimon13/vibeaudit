// @vitest-environment node
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

// Regression guard. Every Sentry.init in the repo spreads SENTRY_SHARED_OPTIONS
// (src/lib/sentry/options.ts): without it the SDK sends the session cookie, the
// Authorization header and every query string to a third party.
//
// The scan covers the files at the repository root, src/ (without
// src/generated/) and scripts/. It reads each `Sentry.init(...)` call, and
// `initWithoutDefaultIntegrations`, up to its closing parenthesis. The spread
// must be the last property: a key after it overrides a shared option. An
// `init` imported by name from a Sentry package, or a Sentry namespace under
// another name (imported, required or loaded at run time), would hide a call
// from the scan, so both fail too. So does an `init` taken out of a Sentry
// module another way: destructured, from require(), or from a dynamic import.

const ROOT = resolve(__dirname, "../..");
const SCAN_DIRS = [join(ROOT, "src"), join(ROOT, "scripts")];
const GENERATED = join(ROOT, "src", "generated");
const SOURCE_FILE = /\.[cm]?[jt]sx?$/;

const INIT_CALL = /\bSentry\s*\.\s*init(?:WithoutDefaultIntegrations)?\s*\(/g;
// The spread, then only the end of the object and of the call.
const SHARED_SPREAD_LAST = /\.\.\.\s*SENTRY_SHARED_OPTIONS\s*,?\s*\}\s*\)$/;
// `import { init } from "@sentry/…"`, also `init as start` among other names.
// `import type` brings no value and is allowed.
const NAMED_INIT_IMPORT =
  /\bimport\s+(?!type\b)[^;]*?\{[^}]*(?<!\btype\s+)\binit(?:WithoutDefaultIntegrations)?\b[^}]*\}\s*from\s*["']@sentry\//g;
const NAMESPACE_IMPORT = [
  /\bimport\s+\*\s+as\s+(\w+)\s+from\s*["']@sentry\//g,
  /\b(?:const|let|var)\s+(\w+)\s*=\s*(?:await\s+)?(?:require|import)\s*\(\s*["']@sentry\//g,
];
// `const { init } = Sentry`, `= require("@sentry/…")`, `= await import("@sentry/…")`,
// and `require("@sentry/…").init` or `(await import("@sentry/…")).init`; the
// same for `initWithoutDefaultIntegrations`.
const OTHER_INIT_ACCESS = [
  /\{[^}]*\binit(?:WithoutDefaultIntegrations)?\b[^}]*\}\s*=\s*(?:await\s+)?(?:Sentry\b|(?:require|import)\s*\(\s*["']@sentry\/)/g,
  /\b(?:require|import)\s*\(\s*["']@sentry\/[^"']*["']\s*\)\s*\)?\s*\.\s*init(?:WithoutDefaultIntegrations)?\b/g,
];

const EXPECTED_INIT_FILES = [
  "scripts/worker.ts",
  "src/instrumentation-client.ts",
  "src/instrumentation.ts",
];

function collectFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (full !== GENERATED && entry.name !== "node_modules") files.push(...collectFiles(full));
    } else if (SOURCE_FILE.test(entry.name)) {
      files.push(full);
    }
  }
  return files;
}

function rootFiles(): string[] {
  return readdirSync(ROOT, { withFileTypes: true })
    .filter((entry) => entry.isFile() && SOURCE_FILE.test(entry.name))
    .map((entry) => join(ROOT, entry.name));
}

function repoPath(file: string): string {
  return relative(ROOT, file).split("\\").join("/");
}

function lineAt(source: string, index: number): number {
  return source.slice(0, index).split("\n").length;
}

/** The text of each `Sentry.init(` call, from the name to its closing parenthesis. */
function initCalls(source: string): { line: number; text: string }[] {
  return [...source.matchAll(INIT_CALL)].map((match) => {
    let depth = 0;
    let end = source.length;
    for (let i = match.index + match[0].length - 1; i < source.length; i++) {
      if (source[i] === "(") depth++;
      if (source[i] === ")") depth--;
      if (depth === 0) {
        end = i + 1;
        break;
      }
    }
    return { line: lineAt(source, match.index), text: source.slice(match.index, end) };
  });
}

function namedInitImports(source: string): number[] {
  return [...source.matchAll(NAMED_INIT_IMPORT)].map((match) => lineAt(source, match.index));
}

function otherInitAccess(source: string): number[] {
  return OTHER_INIT_ACCESS.flatMap((pattern) =>
    [...source.matchAll(pattern)].map((match) => lineAt(source, match.index))
  ).sort((a, b) => a - b);
}

function sharesOptions(callText: string): boolean {
  return SHARED_SPREAD_LAST.test(callText);
}

function otherNamespaceNames(source: string): string[] {
  return NAMESPACE_IMPORT.flatMap((pattern) => [...source.matchAll(pattern)])
    .map((match) => match[1] ?? "")
    .filter((name) => name !== "Sentry");
}

describe("every Sentry.init spreads SENTRY_SHARED_OPTIONS", () => {
  const files = [...rootFiles(), ...SCAN_DIRS.flatMap(collectFiles)].map((file) => ({
    path: repoPath(file),
    source: readFileSync(file, "utf8"),
  }));

  it("finds no Sentry.init without the shared options", () => {
    const offenders = files.flatMap(({ path, source }) =>
      initCalls(source)
        .filter((call) => !sharesOptions(call.text))
        .map((call) => `${path}:${call.line}`)
    );

    expect(
      offenders,
      `Spread SENTRY_SHARED_OPTIONS (src/lib/sentry/options.ts) into:\n${offenders.join("\n")}`
    ).toEqual([]);
  });

  // Positive control: the scan must see the three calls that exist, or a
  // broken pattern would pass the check above on any code.
  it("scans the files at the repository root", () => {
    expect(files.map(({ path }) => path)).toContain("next.config.ts");
  });

  it("finds exactly the three init calls: server, browser, worker", () => {
    const callFiles = files.flatMap(({ path, source }) => initCalls(source).map(() => path));

    expect(callFiles.sort()).toEqual(EXPECTED_INIT_FILES);
  });

  it("finds no init imported by name from a Sentry package", () => {
    const offenders = files.flatMap(({ path, source }) =>
      namedInitImports(source).map((line) => `${path}:${line}`)
    );

    expect(offenders).toEqual([]);
  });

  it("finds no init taken out of a Sentry module another way", () => {
    const offenders = files.flatMap(({ path, source }) =>
      otherInitAccess(source).map((line) => `${path}:${line}`)
    );

    expect(offenders).toEqual([]);
  });

  it("finds no Sentry namespace under another name", () => {
    const offenders = files.flatMap(({ path, source }) =>
      otherNamespaceNames(source).map((name) => `${path} as ${name}`)
    );

    expect(offenders).toEqual([]);
  });

  describe("the patterns", () => {
    it("read a call up to its closing parenthesis, over several lines", () => {
      const source = [
        "Sentry.init({",
        "  dsn: process.env.SENTRY_DSN,",
        "  integrations: [a()],",
        "  ...SENTRY_SHARED_OPTIONS,",
        "});",
        "Sentry.init({ dsn });",
      ].join("\n");

      const calls = initCalls(source);

      expect(calls.map((call) => call.line)).toEqual([1, 6]);
      expect(calls.map((call) => sharesOptions(call.text))).toEqual([true, false]);
    });

    it("do not take a spread after the call for one inside it", () => {
      const [call] = initCalls("Sentry.init({ dsn }); const o = { ...SENTRY_SHARED_OPTIONS };");

      expect(call && sharesOptions(call.text)).toBe(false);
    });

    it("match an init imported by name, also renamed or among other names", () => {
      expect(namedInitImports('import { init } from "@sentry/nextjs";')).toEqual([1]);
      expect(namedInitImports('import { captureException, init as start } from "@sentry/node";')).toEqual([1]);
      expect(namedInitImports('import {\n  flush,\n  init,\n} from "@sentry/browser";')).toEqual([1]);
    });

    it("leave a type import and other names alone", () => {
      expect(namedInitImports('import type { init } from "@sentry/nextjs";')).toEqual([]);
      expect(namedInitImports('import { type init } from "@sentry/nextjs";')).toEqual([]);
      expect(namedInitImports('import { captureException } from "@sentry/nextjs";')).toEqual([]);
      expect(namedInitImports('import { init } from "@/lib/other";')).toEqual([]);
    });

    it("match an init destructured, required or imported at run time", () => {
      expect(otherInitAccess("const { init } = Sentry;")).toEqual([1]);
      expect(
        otherInitAccess('const { captureException, init: start } = require("@sentry/node");')
      ).toEqual([1]);
      expect(otherInitAccess('require("@sentry/node").init({ dsn });')).toEqual([1]);
      expect(otherInitAccess('const { init } = await import("@sentry/nextjs");')).toEqual([1]);
      expect(otherInitAccess('(await import("@sentry/nextjs")).init({ dsn });')).toEqual([1]);
    });

    it("leave other destructurings and the namespace call alone", () => {
      expect(otherInitAccess("const { captureException } = Sentry;")).toEqual([]);
      expect(otherInitAccess('const { init } = await import("@/lib/other");')).toEqual([]);
      expect(otherInitAccess("Sentry.init({ ...SENTRY_SHARED_OPTIONS });")).toEqual([]);
    });

    it("read initWithoutDefaultIntegrations as an init", () => {
      expect(initCalls("Sentry.initWithoutDefaultIntegrations({ dsn });").map((call) => call.line)).toEqual([1]);
      expect(
        namedInitImports('import { initWithoutDefaultIntegrations } from "@sentry/node";')
      ).toEqual([1]);
      expect(otherInitAccess("const { initWithoutDefaultIntegrations } = Sentry;")).toEqual([1]);
      expect(
        otherInitAccess('require("@sentry/node").initWithoutDefaultIntegrations({ dsn });')
      ).toEqual([1]);
      expect(
        otherInitAccess('(await import("@sentry/node")).initWithoutDefaultIntegrations({ dsn });')
      ).toEqual([1]);
    });

    it("take the shared options only as the last property: a later key overrides them", () => {
      const shared = (code: string) => initCalls(code).map((call) => sharesOptions(call.text));

      expect(shared("Sentry.init({ dsn, ...SENTRY_SHARED_OPTIONS });")).toEqual([true]);
      expect(shared("Sentry.init({\n  dsn,\n  ...SENTRY_SHARED_OPTIONS,\n});")).toEqual([true]);
      expect(shared("Sentry.init({ ...SENTRY_SHARED_OPTIONS, beforeSend: undefined });")).toEqual([false]);
      expect(shared("Sentry.init({ ...SENTRY_SHARED_OPTIONS, ...other });")).toEqual([false]);
    });

    it("match a Sentry namespace taken from require() or a dynamic import", () => {
      expect(otherNamespaceNames('const SentrySdk = await import("@sentry/nextjs");')).toEqual([
        "SentrySdk",
      ]);
      expect(otherNamespaceNames('const sdk = require("@sentry/node");')).toEqual(["sdk"]);
      expect(otherNamespaceNames('const Sentry = await import("@sentry/nextjs");')).toEqual([]);
    });

    it("scan every JavaScript and TypeScript extension", () => {
      for (const name of ["a.js", "a.cjs", "a.mjs", "a.jsx", "a.ts", "a.tsx", "a.mts", "a.cts"]) {
        expect(SOURCE_FILE.test(name), name).toBe(true);
      }
    });

    it("match a Sentry namespace under another name", () => {
      expect(otherNamespaceNames('import * as SentrySdk from "@sentry/nextjs";')).toEqual([
        "SentrySdk",
      ]);
      expect(otherNamespaceNames('import * as Sentry from "@sentry/nextjs";')).toEqual([]);
    });
  });
});
