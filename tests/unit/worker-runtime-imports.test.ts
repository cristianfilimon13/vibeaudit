// @vitest-environment node
import { readdirSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// The worker image has the production dependencies only (`npm ci --omit=dev`).
// The worker runs src/lib and its scripts as source, through tsx, so a package
// that one of these files imports from devDependencies is missing in the image
// and fails only at runtime. This guard reads the files and fails first. It
// sees literal specifiers only: an import built from a variable escapes it.

const ROOT = path.resolve(__dirname, "../..");
const PACKAGE = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as {
  dependencies?: Record<string, string>;
};
const DEPENDENCIES = new Set(Object.keys(PACKAGE.dependencies ?? {}));

// The worker entry point, its boot env, and the password reset command that
// SELF-HOSTING.md runs in the worker container.
const WORKER_SCRIPTS = ["scripts/worker.ts", "scripts/worker-boot-env.ts", "scripts/set-password.ts"];

/** Every module specifier the file loads at runtime; type-only imports and exports are left out. */
function runtimeSpecifiers(fileName: string, text: string): string[] {
  const kind = fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, false, kind);
  const specifiers: string[] = [];
  const add = (node: ts.Node | undefined) => {
    if (node && ts.isStringLiteralLike(node)) specifiers.push(node.text);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      if (!node.importClause?.isTypeOnly) add(node.moduleSpecifier);
    } else if (ts.isExportDeclaration(node)) {
      if (!node.isTypeOnly) add(node.moduleSpecifier);
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const isImport = callee.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(callee) && callee.text === "require";
      if (isImport || isRequire) add(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return specifiers;
}

/** The npm package a specifier names, or null for a path alias, a relative path or a Node builtin. */
function packageName(specifier: string): string | null {
  if (/^(\.|\/|@\/|node:)/.test(specifier)) return null;
  const segments = specifier.split("/");
  const name = specifier.startsWith("@") ? segments.slice(0, 2).join("/") : segments[0];
  if (builtinModules.includes(name) || builtinModules.includes(specifier)) return null;
  return name;
}

const runtimePackages = (fileName: string, text: string): string[] => [
  ...new Set(
    runtimeSpecifiers(fileName, text)
      .map(packageName)
      .filter((name): name is string => name !== null)
  ),
];

/** The packages the file loads at runtime that are not in `dependencies`. */
const missingFromDependencies = (fileName: string, text: string): string[] =>
  runtimePackages(fileName, text).filter((name) => !DEPENDENCIES.has(name));

function workerFiles(): string[] {
  const lib = readdirSync(path.join(ROOT, "src/lib"), { recursive: true, encoding: "utf8" })
    .filter((entry) => /\.tsx?$/.test(entry))
    .map((entry) => path.join("src/lib", entry));
  return [...lib, ...WORKER_SCRIPTS];
}

describe("the packages the worker loads at runtime", () => {
  it("flags a value import from a dev dependency, and not a type-only one", () => {
    expect(missingFromDependencies("inline.ts", 'import { x } from "vitest";')).toEqual(["vitest"]);
    expect(missingFromDependencies("inline.ts", 'import type { y } from "vitest";')).toEqual([]);
  });

  it("reads every runtime form of a specifier and names the package", () => {
    const text = [
      'import a from "pkg-default";',
      'import * as b from "@scope/pkg/sub/path";',
      'import "pkg-side-effect";',
      'export { c } from "pkg-reexport";',
      'export * from "pkg-star";',
      'export type { D } from "pkg-type-reexport";',
      'import type E from "pkg-type-import";',
      'const f = await import("pkg-dynamic");',
      'const g = require("pkg-require/sub");',
      "type H = typeof import(\"pkg-import-type\");",
      'import i from "./relative";',
      'import j from "@/lib/alias";',
      'import k from "node:fs";',
      'import l from "child_process";',
      'import m from "fs/promises";',
    ].join("\n");
    expect(runtimePackages("inline.ts", text).sort()).toEqual(
      [
        "@scope/pkg",
        "pkg-default",
        "pkg-dynamic",
        "pkg-reexport",
        "pkg-require",
        "pkg-side-effect",
        "pkg-star",
      ].sort()
    );
  });

  // It parses every file of src/lib and the worker scripts: about 1 s alone,
  // more than the 5 s default when the whole suite shares a loaded machine.
  it("finds every package that src/lib and the worker scripts import in dependencies", () => {
    const files = workerFiles();
    expect(files).toEqual(expect.arrayContaining(WORKER_SCRIPTS));

    const seen = new Set<string>();
    const problems: string[] = [];
    for (const file of files) {
      const text = readFileSync(path.join(ROOT, file), "utf8");
      for (const name of runtimePackages(file, text)) {
        seen.add(name);
        if (!DEPENDENCIES.has(name)) problems.push(`${file}: ${name} is not in dependencies`);
      }
    }
    expect(problems).toEqual([]);
    // The guard is not vacuous: it reads the real imports of the worker.
    expect([...seen]).toEqual(expect.arrayContaining(["bullmq", "ioredis", "@prisma/adapter-pg"]));
  }, 30_000);
});
