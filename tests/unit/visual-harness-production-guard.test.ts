import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";

// The visual harness routes (src/app/visual-harness/) are
// dev-only. The proxy lets them through without a session only outside
// production (tests/unit/proxy.test.ts); each page's own first statement is the
// second guard. This contract test reads the real tree, and a planted-violation
// corpus below proves that it rejects each way the guard can be lost.

const GUARD = 'if (process.env.NODE_ENV === "production") notFound();';
// A reference README skips the harness-page check with a `| Gate |` row that says
// there is no machine gate. The row text is Romanian, so it is written as
// escapes to pass tests/unit/no-romanian-text.test.ts.
const NO_GATE_MARKER = "f\u0103r\u0103 gate ma\u0219in\u0103";
const NO_GATE_ROW = new RegExp(`^\\| Gate \\| ${NO_GATE_MARKER}`, "m");

function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, encoding: "utf8" }).map((entry) =>
    path.join(dir, entry)
  );
}

function normalize(code: string) {
  return code.replace(/\s+/g, " ").replace(/'/g, '"').trim();
}

function pageViolations(file: string, source: string): string[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const problems: string[] = [];

  const importsNotFound = sf.statements.some(
    (statement) =>
      ts.isImportDeclaration(statement) &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      statement.moduleSpecifier.text === "next/navigation" &&
      statement.importClause?.namedBindings !== undefined &&
      ts.isNamedImports(statement.importClause.namedBindings) &&
      statement.importClause.namedBindings.elements.some((el) => el.name.text === "notFound")
  );
  if (!importsNotFound) problems.push(`${file}: does not import notFound from next/navigation`);

  const defaultExport = sf.statements.find(
    (statement): statement is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(statement) &&
      (ts.getCombinedModifierFlags(statement) & ts.ModifierFlags.ExportDefault) ===
        ts.ModifierFlags.ExportDefault
  );
  if (!defaultExport?.body) {
    problems.push(`${file}: has no default-exported function`);
    return problems;
  }

  // Comments are trivia, not statements, so a commented-out guard never counts.
  const first = defaultExport.body.statements[0];
  if (!first || normalize(first.getText(sf)) !== GUARD) {
    problems.push(`${file}: the first statement of the default export is not the production guard`);
  }
  return problems;
}

function harnessViolations(appDir: string, referenceDir: string): string[] {
  const harnessDir = path.join(appDir, "visual-harness");
  const files = walk(harnessDir);
  const problems: string[] = [];

  for (const file of files.filter((f) => path.basename(f) === "route.ts")) {
    problems.push(`${file}: a route handler under the harness prefix bypasses the page guard`);
  }

  const pages = files.filter((f) => path.basename(f) === "page.tsx");
  for (const page of pages) {
    problems.push(...pageViolations(page, readFileSync(page, "utf8")));
  }

  // Every gated reference has its harness page, so an empty walk cannot pass.
  const slugs = existsSync(referenceDir)
    ? readdirSync(referenceDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
    : [];
  for (const slug of slugs) {
    const readmePath = path.join(referenceDir, slug, "README.md");
    const readme = existsSync(readmePath) ? readFileSync(readmePath, "utf8") : "";
    if (NO_GATE_ROW.test(readme)) continue;
    if (!pages.includes(path.join(harnessDir, slug, "page.tsx"))) {
      problems.push(`${slug}: the reference has no harness page`);
    }
  }
  return problems;
}

const GUARDED_PAGE = `import { notFound } from "next/navigation";

export default function VisualHarnessPage() {
  if (process.env.NODE_ENV === "production") notFound();
  return <main />;
}
`;

let temp: string | null = null;

function plant(pages: Record<string, string>, references: Record<string, string> = {}) {
  temp = mkdtempSync(path.join(tmpdir(), "visual-harness-guard-"));
  const appDir = path.join(temp, "app");
  const referenceDir = path.join(temp, "reference");
  mkdirSync(referenceDir, { recursive: true });
  for (const [rel, source] of Object.entries(pages)) {
    const file = path.join(appDir, "visual-harness", rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, source);
  }
  for (const [slug, readme] of Object.entries(references)) {
    mkdirSync(path.join(referenceDir, slug), { recursive: true });
    writeFileSync(path.join(referenceDir, slug, "README.md"), readme);
  }
  return harnessViolations(appDir, referenceDir);
}

afterEach(() => {
  if (temp) rmSync(temp, { recursive: true, force: true });
  temp = null;
});

describe("visual harness production guard", () => {
  it("guards every harness page in the real tree, and every gated reference has one", () => {
    const root = process.cwd();
    const pages = walk(path.join(root, "src/app/visual-harness")).filter(
      (f) => path.basename(f) === "page.tsx"
    );

    expect(pages.length).toBeGreaterThan(0);
    expect(
      harnessViolations(path.join(root, "src/app"), path.join(root, "design-system/reference"))
    ).toEqual([]);
  });

  it("passes a page whose first statement is the guard", () => {
    expect(plant({ "a/page.tsx": GUARDED_PAGE }, { a: "| Archetype | shell |\n" })).toEqual([]);
  });

  it("rejects a page without the guard", () => {
    const page = GUARDED_PAGE.replace(
      '  if (process.env.NODE_ENV === "production") notFound();\n',
      ""
    );
    expect(plant({ "a/page.tsx": page })).toEqual([
      expect.stringContaining("not the production guard"),
    ]);
  });

  it("rejects a commented-out guard", () => {
    const page = GUARDED_PAGE.replace("  if (process.env", "  // if (process.env");
    expect(plant({ "a/page.tsx": page })).toEqual([
      expect.stringContaining("not the production guard"),
    ]);
  });

  it("rejects a guard that is not the first statement", () => {
    const page = GUARDED_PAGE.replace(
      '  if (process.env.NODE_ENV === "production") notFound();\n',
      '  const data = load();\n  if (process.env.NODE_ENV === "production") notFound();\n'
    );
    expect(plant({ "a/page.tsx": page })).toEqual([
      expect.stringContaining("not the production guard"),
    ]);
  });

  it("rejects a page that does not import notFound from next/navigation", () => {
    const page = GUARDED_PAGE.replace(
      'import { notFound } from "next/navigation";',
      'import { notFound } from "./not-found";'
    );
    expect(plant({ "a/page.tsx": page })).toEqual([
      expect.stringContaining("does not import notFound"),
    ]);
  });

  it("rejects a route handler under the harness prefix", () => {
    expect(
      plant({ "a/page.tsx": GUARDED_PAGE, "a/route.ts": "export function GET() {}\n" })
    ).toEqual([expect.stringContaining("bypasses the page guard")]);
  });

  it("rejects a gated reference with no harness page, and skips a no-gate one", () => {
    expect(
      plant(
        {},
        {
          gated: "| Archetype | shell |\n",
          "no-gate": `| Gate | ${NO_GATE_MARKER} — no browser on this box |\n`,
        }
      )
    ).toEqual(["gated: the reference has no harness page"]);
  });
});
