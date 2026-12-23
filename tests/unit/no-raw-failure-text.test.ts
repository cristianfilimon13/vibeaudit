// @vitest-environment node
import path from "node:path";
import ts from "typescript";
import { beforeAll, describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "../..");
const FIELDS = new Set(["errorMessage", "repoCloneError", "graphIndexError", "promptGenerationError"]);
const WRITES = new Set(["data", "create", "update"]);
const MUTATIONS = new Set([
  "create", "createMany", "createManyAndReturn", "update", "updateMany", "updateManyAndReturn", "upsert",
]);
const TIMEOUT = 60_000;

// Compile the fixtures beside the real code so the checker sees the actual
// unique-symbol brand, imports, strict null checks and literal types.
function programFor(fixtures: Map<string, string>) {
  const config = ts.readConfigFile(path.join(ROOT, "tsconfig.json"), ts.sys.readFile);
  if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, "\n"));
  const { options, fileNames } = ts.parseJsonConfigFileContent(
    { ...config.config, include: ["src/**/*.ts", "src/**/*.tsx"] }, ts.sys, ROOT
  );
  const host = ts.createCompilerHost(options);
  const read = host.readFile;
  host.readFile = (file) => fixtures.get(file) ?? read(file);
  return ts.createProgram([...fileNames, ...fixtures.keys()], options, host);
}

function unwrap(value: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(value) || ts.isAsExpression(value) ||
         ts.isSatisfiesExpression(value) || ts.isNonNullExpression(value)) {
    value = value.expression;
  }
  return value;
}

function checkWrites(program: ts.Program) {
  const checker = program.getTypeChecker();
  const helper = program.getSourceFile(path.join(ROOT, "src/lib/audit/failure-text.ts"));
  const brand = helper?.statements.find((s): s is ts.TypeAliasDeclaration =>
    ts.isTypeAliasDeclaration(s) && s.name.text === "PublicFailureText"
  );
  if (!brand) throw new Error("Cannot resolve PublicFailureText");
  const publicText = checker.getTypeAtLocation(brand);
  const problems = new Map<string, string[]>();
  let writes = 0;

  function report(node: ts.Node, rule: string) {
    const source = node.getSourceFile();
    const file = path.relative(ROOT, source.fileName);
    const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
    const messages = problems.get(source.fileName) ?? [];
    messages.push(`${file}:${line}: ${rule}`);
    problems.set(source.fileName, messages);
  }

  function safe(type: ts.Type): boolean {
    if (type.isUnion()) return type.types.every(safe);
    if (type.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.StringLiteral)) return true;
    return type.isIntersection() && checker.isTypeAssignableTo(type, publicText);
  }

  function safeSubstitution(type: ts.Type): boolean {
    if (type.isUnion()) return type.types.every(safeSubstitution);
    return !!(type.flags & (ts.TypeFlags.NumberLike | ts.TypeFlags.StringLiteral));
  }

  function nameOf(name: ts.PropertyName): string {
    if (!ts.isComputedPropertyName(name)) return name.text;
    const key = checker.getTypeAtLocation(name.expression);
    return key.isStringLiteral() ? key.value : "";
  }

  // Follow local payloads and helper aliases, including the value behind { data }.
  function resolveValue(expression: ts.Expression, seen = new Set<ts.Expression>()): ts.Expression {
    const value = unwrap(expression);
    if (!ts.isIdentifier(value) || seen.has(value)) return value;
    const symbol = ts.isShorthandPropertyAssignment(value.parent)
      ? checker.getShorthandAssignmentValueSymbol(value.parent)
      : checker.getSymbolAtLocation(value);
    const decl = symbol?.valueDeclaration;
    if (!decl || !ts.isVariableDeclaration(decl) || !decl.initializer) return value;
    seen.add(value);
    return resolveValue(decl.initializer, seen);
  }

  function calledName(expression: ts.Expression): string {
    const callee = resolveValue(expression);
    if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
    if (ts.isElementAccessExpression(callee) && ts.isStringLiteralLike(callee.argumentExpression)) {
      return callee.argumentExpression.text;
    }
    if (!ts.isIdentifier(callee)) return "";
    const symbol = checker.getSymbolAtLocation(callee);
    return symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol).name : callee.text;
  }

  function isNote(text: ts.Expression) {
    return ts.isStringLiteralLike(text) || (ts.isTemplateExpression(text) &&
      text.templateSpans.every((span) => safeSubstitution(checker.getTypeAtLocation(span.expression))));
  }

  function checkField(node: ts.Node, field: string, type: ts.Type) {
    writes++;
    if (!safe(type)) report(node, `${field} must be PublicFailureText, a string literal, null or undefined`);
  }

  // Only inline literals and a single-use const payload can be checked by
  // their initializer alone. A later assignment or escaping alias can change
  // any property. In those cases use the type reaching the write instead.
  function binding(identifier: ts.Identifier) {
    return ts.isShorthandPropertyAssignment(identifier.parent)
      ? checker.getShorthandAssignmentValueSymbol(identifier.parent)
      : checker.getSymbolAtLocation(identifier);
  }

  function usedElsewhere(identifier: ts.Identifier, symbol: ts.Symbol): boolean {
    function other(node: ts.Node): boolean | undefined {
      if (ts.isIdentifier(node) && node.text === identifier.text && node !== identifier &&
          node.parent !== symbol.valueDeclaration && binding(node) === symbol) return true;
      return ts.forEachChild(node, other);
    }
    return !!other(identifier.getSourceFile());
  }

  function checkRowType(value: ts.Expression, type: ts.Type) {
    for (const part of type.isUnion() ? type.types : [type]) {
      if (checker.isArrayType(part) || checker.isTupleType(part)) {
        const element = part.getNumberIndexType();
        if (element) checkRowType(value, element);
        continue;
      }
      for (const field of FIELDS) {
        const prop = part.getProperty(field);
        if (prop) checkField(value, field, checker.getTypeOfSymbolAtLocation(prop, value));
      }
    }
  }

  function checkObject(expr: ts.Expression, spread = false, seen = new Set<ts.Expression>()) {
    let value = unwrap(expr);
    if (!spread && ts.isIdentifier(value)) {
      const symbol = binding(value);
      const decl = symbol?.valueDeclaration;
      if (symbol && decl && ts.isVariableDeclaration(decl) && (decl.parent.flags & ts.NodeFlags.Const) &&
          decl.initializer && ts.isObjectLiteralExpression(decl.initializer) && !usedElsewhere(value, symbol)) {
        value = decl.initializer;
      }
    }
    if (seen.has(value)) return;
    seen.add(value);
    if (ts.isConditionalExpression(value)) {
      checkObject(value.whenTrue, spread, seen);
      checkObject(value.whenFalse, spread, seen);
    } else if (ts.isArrayLiteralExpression(value)) {
      for (const row of value.elements) {
        if (ts.isSpreadElement(row)) checkObject(row.expression, true, seen);
        else checkObject(row, spread, seen);
      }
    } else if (ts.isObjectLiteralExpression(value)) {
      for (const prop of value.properties) {
        if (ts.isSpreadAssignment(prop)) {
          checkObject(prop.expression, true, seen);
          continue;
        }
        const field = nameOf(prop.name);
        if (!FIELDS.has(field)) continue;
        const rhs = ts.isPropertyAssignment(prop) ? prop.initializer : prop.name;
        checkField(prop, field, checker.getTypeAtLocation(rhs));
      }
    } else {
      // Spreads, helper results and parameters can carry a field on just
      // one branch of a union, including in a shorthand { data } write.
      checkRowType(value, checker.getTypeAtLocation(value));
    }
  }

  // A paginated API response also has a data array. Only exclude a direct
  // response from our actual success helper, never a similarly named writer.
  function isResponse(node: ts.PropertyAssignment | ts.ShorthandPropertyAssignment) {
    const call = node.parent.parent;
    if (!ts.isCallExpression(call) || call.arguments[0] !== node.parent) return false;
    const decl = checker.getResolvedSignature(call)?.declaration;
    return !!decl && ts.isFunctionDeclaration(decl) && decl.name?.text === "success" &&
      decl.getSourceFile().fileName === path.join(ROOT, "src/lib/api/helpers.ts");
  }

  function checkMutationArgs(args: ts.Expression) {
    const value = unwrap(args);
    if (ts.isObjectLiteralExpression(value)) {
      // The visitor checks direct data/create/update properties below.
      for (const prop of value.properties) {
        if (ts.isSpreadAssignment(prop)) checkMutationArgs(prop.expression);
      }
      return;
    }
    const type = checker.getTypeAtLocation(value);
    for (const part of type.isUnion() ? type.types : [type]) {
      for (const key of WRITES) {
        const payload = part.getProperty(key);
        if (payload) checkRowType(value, checker.getTypeOfSymbolAtLocation(payload, value));
      }
    }
  }

  function visit(node: ts.Node) {
    if (ts.isPropertyAssignment(node) && WRITES.has(nameOf(node.name)) && !isResponse(node)) {
      checkObject(node.initializer);
    }
    if (ts.isShorthandPropertyAssignment(node) && WRITES.has(node.name.text) && !isResponse(node)) {
      checkObject(node.name);
    }
    if (ts.isCallExpression(node)) {
      const target = calledName(node.expression);
      // A mutable alias can replace even a safe literal after initialization.
      // Inspect the complete write payload at the point where it is used.
      const args = node.arguments[0];
      if (MUTATIONS.has(target) && args) checkMutationArgs(args);
      if (target === "transitionRun" && node.arguments[3]) checkObject(node.arguments[3]);
      if (target === "publicFailureNote" && (!node.arguments[0] || !isNote(unwrap(node.arguments[0])))) {
        report(node, "publicFailureNote requires literal text with only numbers or string literals interpolated");
      }
    }
    ts.forEachChild(node, visit);
  }

  for (const file of program.getRootFileNames()) {
    const source = program.getSourceFile(file);
    if (!source) throw new Error(`Cannot read ${file}`);
    if (!source.isDeclarationFile) visit(source);
  }
  return { problems, writes };
}

const cases = [
  ['declare const model: { updateMany(v: unknown): void }; const args = {data: {errorMessage: "ok"}}; args.data.errorMessage = error.message; model.updateMany({...args})', "errorMessage"],
  ['declare const model: { createMany(v: unknown): void }; const args = {data: [{repoCloneError: "ok"}]}; args.data[0].repoCloneError = error.message; model.createMany({...args})', "repoCloneError"],
  ['declare const model: { updateMany(v: unknown): void }; const args = {data: {errorMessage: "ok"}}; args.data.errorMessage = error.message; model.updateMany(args)', "errorMessage"],
  ['declare const model: { createMany(v: unknown): void }; const args = {data: [{repoCloneError: "ok"}]}; args.data[0].repoCloneError = error.message; model.createMany(args)', "repoCloneError"],
  ['declare const model: { create(v: unknown): void }; const args = {data: {errorMessage: publicFailureNote("ok")}}; model.create(args)', null],
  ['import { success } from "@/lib/api/helpers"; success({ data: [{ errorMessage: error.message }] })', null],
  ['declare function success(data: unknown): void; success({ data: [{ errorMessage: error.message }] })', "errorMessage"],
  ['({ data: [{ errorMessage: error.message }] })', "errorMessage"],
  ['const rows = [{ repoCloneError: error.message }]; ({ data: rows })', "repoCloneError"],
  ['function save(rows: readonly ({ graphIndexError: string } | {})[]) { return { data: [...rows] }; }', "graphIndexError"],
  ['({ data: [{ errorMessage: "literal" }, { errorMessage: publicFailureNote("ok") }] })', null],
  ['const rows = [{ promptGenerationError: publicFailureNote("ok") }]; ({ data: rows })', null],
  ['({ data: { errorMessage: error.message } })', "errorMessage"],
  ['const data = { errorMessage: error.message }; ({ data })', "errorMessage"],
  ['const row = { errorMessage: error.message }; ({ data: row })', "errorMessage"],
  ['const row = { errorMessage: "literal" }; ({ data: row })', null],
  ['const row = { errorMessage: "safe" }; row.errorMessage = error.message; ({ data: row })', "errorMessage"],
  ['const row = { errorMessage: "safe" }; row.errorMessage = error.message; ({ data: { ...row } })', "errorMessage"],
  ['const row = { errorMessage: "safe" }; const alias = row; alias.errorMessage = error.message; ({ create: row })', "errorMessage"],
  ['function write(data: { graphIndexError: string }) { return { data }; }', "graphIndexError"],
  ['function write(row: { repoCloneError: string }) { return { create: row }; }', "repoCloneError"],
  ['const payload = () => ({ promptGenerationError: error.message }); ({ update: payload() })', "promptGenerationError"],
  ['declare function payload(): { errorMessage: string } | {}; transitionRun("id", "FAILED", {}, payload())', "errorMessage"],
  ['const row = { errorMessage: publicFailureNote("safe") }; ({ data: { ...row } })', null],
  ['const row = { errorMessage: "safe" } as const; ({ create: { ...row } })', null],
  ['const note = publicFailureNote; note(error.message)', "publicFailureNote"],
  ['({ data: { errorMessage: count ? "safe" : error.message } })', "errorMessage"],
  ['({ data: { errorMessage: publicFailureText(error, { phase: "audit" }) } })', null],
  ['({ create: { errorMessage: "literal" } })', null],
  ['publicFailureNote(error.message)', "publicFailureNote"],
  ['import { publicFailureNote as note } from "@/lib/audit/failure-text"; note(error.message)', "publicFailureNote"],
  ['publicFailureNote(`Failure: ${error.message}`)', "publicFailureNote"],
  ['publicFailureNote(`${count} ${count === 1 ? "check" : "checks"} failed`)', null],
  ['const repoCloneError = error.message; ({ update: { repoCloneError } })', "repoCloneError"],
  ['const row = { graphIndexError: error.message }; ({ data: { ...row } })', "graphIndexError"],
  ['transitionRun("id", "FAILED", {}, { promptGenerationError: error.message })', "promptGenerationError"],
  ['({ data: { ...{ errorMessage: null }, repoCloneError: undefined } })', null],
] as const;

describe("persisted failures", () => {
  const fixtures = new Map(cases.map(([code], index) => [
    path.join(ROOT, `fixture-${index}.ts`),
    [
      'import { publicFailureNote, publicFailureText } from "@/lib/audit/failure-text";',
      'declare const error: Error, count: number;',
      'declare function transitionRun(...args: unknown[]): void;',
      code,
    ].join("\n"),
  ]));
  let scan: ReturnType<typeof checkWrites>;

  beforeAll(() => {
    scan = checkWrites(programFor(fixtures));
  }, TIMEOUT);

  it("only writes public failure text in src", () => {
    expect(scan.writes).toBeGreaterThan(30);
    expect([...scan.problems].flatMap(([file, messages]) => fixtures.has(file) ? [] : messages)).toEqual([]);
  });

  [...fixtures.keys()].forEach((file, index) => {
    const [code, rule] = cases[index];
    it(`${rule ? "rejects" : "allows"} ${code}`, () => {
      expect(scan.problems.get(file) ?? []).toEqual(
        rule ? [expect.stringContaining(`fixture-${index}.ts:4: ${rule}`)] : []
      );
    });
  });
});
