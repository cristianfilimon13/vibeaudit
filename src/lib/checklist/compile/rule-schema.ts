/**
 * The strict schema of a compiled rule pair.
 *
 * A compiled check is ONE Opengrep YAML file with exactly two rules sharing an
 * anchor: `${checkKey}.inventory` (every examined element) and
 * `${checkKey}.violation` (the inventory plus the negative conditions).
 *
 * Keys are allow-listed: `id, message, severity,
 * languages, pattern*, patterns, pattern-either, pattern-not*, pattern-inside,
 * metavariable-regex, metavariable-pattern, mode: taint,
 * pattern-sources/sinks/sanitizers/propagators, paths, metadata`. Rejected
 * anywhere in the file: `fix`, `fix-regex`, any `r2c-internal-*` key, and
 * `paths` that point outside the repo. Every rejection reason is written for
 * the compiler's next attempt, so it names the rule and the key.
 */
import { parseDocument } from "yaml";

export type RulePairParseResult =
  | {
      ok: true;
      inventoryRuleId: string;
      violationRuleId: string;
      languages: string[];
      interfile: boolean;
    }
  | { ok: false; reason: string };

export const INVENTORY_SUFFIX = ".inventory";
export const VIOLATION_SUFFIX = ".violation";

const CHECK_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

/** Operators that match code (string values), incl. the negative and context ones. */
const STRING_PATTERN_KEYS = new Set([
  "pattern",
  "pattern-not",
  "pattern-inside",
  "pattern-not-inside",
  "pattern-regex",
  "pattern-not-regex",
]);

/** Every operator allowed where an operator may appear. */
const OPERATOR_KEYS = new Set([
  ...STRING_PATTERN_KEYS,
  "patterns",
  "pattern-either",
  "metavariable-regex",
  "metavariable-pattern",
]);

const TAINT_KEYS = new Set([
  "pattern-sources",
  "pattern-sinks",
  "pattern-sanitizers",
  "pattern-propagators",
]);

const RULE_META_KEYS = new Set(["id", "message", "severity", "languages", "metadata", "paths", "mode"]);

/** Extra keys a taint spec item may carry next to its operators. */
const TAINT_ITEM_EXTRA_KEYS = new Set(["from", "to", "by-side-effect", "exact"]);

/** Literals that are Semgrep syntax, not project values. */
const NON_LITERAL_STRINGS = new Set(["...", ""]);

class RuleSchemaError extends Error {}

type Mapping = Record<string, unknown>;

export function parseRulePair(ruleYaml: string): RulePairParseResult {
  try {
    return { ok: true, ...checkRulePair(ruleYaml) };
  } catch (error) {
    if (error instanceof RuleSchemaError) return { ok: false, reason: error.message };
    throw error;
  }
}

/**
 * The quoted string literals inside the code patterns of a rule file (regex
 * operators excluded). The validator's "value vs criterion" lint compares them
 * with the entry's `allowedLiterals`. Semgrep's `"..."` (any string) is syntax,
 * not a literal. Call only on YAML that `parseRulePair` accepted.
 */
export function extractPatternLiterals(ruleYaml: string): string[] {
  const root = loadYaml(ruleYaml);
  const literals = new Set<string>();
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (!isMapping(node)) return;
    for (const [key, value] of Object.entries(node)) {
      if (key === "metadata" || key === "message" || key === "paths") continue;
      if (typeof value === "string" && STRING_PATTERN_KEYS.has(key) && !key.endsWith("-regex")) {
        for (const literal of quotedLiterals(value)) literals.add(literal);
      } else {
        visit(value);
      }
    }
  };
  visit(root);
  return [...literals].sort();
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

function checkRulePair(ruleYaml: string): Omit<Extract<RulePairParseResult, { ok: true }>, "ok"> {
  const root = loadYaml(ruleYaml);
  if (!isMapping(root)) fail("the file must be a YAML mapping with a `rules:` list");
  rejectForbiddenKeys(root, "");
  const extraTop = Object.keys(root).filter((key) => key !== "rules");
  if (extraTop.length > 0) fail(`only \`rules:\` is allowed at the top level, found: ${extraTop.join(", ")}`);
  const rules = root.rules;
  if (!Array.isArray(rules) || rules.length !== 2) {
    fail(
      `\`rules:\` must hold exactly 2 rules (\`<checkKey>${INVENTORY_SUFFIX}\` and \`<checkKey>${VIOLATION_SUFFIX}\`), found ${Array.isArray(rules) ? rules.length : "none"}`
    );
  }

  const checked = rules.map((rule, index) => checkRule(rule, index));
  const inventory = checked.filter((rule) => rule.id.endsWith(INVENTORY_SUFFIX));
  const violation = checked.filter((rule) => rule.id.endsWith(VIOLATION_SUFFIX));
  if (inventory.length !== 1 || violation.length !== 1) {
    fail(
      `the two rule ids must be \`<checkKey>${INVENTORY_SUFFIX}\` and \`<checkKey>${VIOLATION_SUFFIX}\`, found: ${checked.map((rule) => rule.id).join(", ")}`
    );
  }
  const inventoryKey = inventory[0].id.slice(0, -INVENTORY_SUFFIX.length);
  const violationKey = violation[0].id.slice(0, -VIOLATION_SUFFIX.length);
  if (inventoryKey !== violationKey) {
    fail(`both rule ids must share one checkKey, found "${inventoryKey}" and "${violationKey}"`);
  }
  if (!CHECK_KEY_PATTERN.test(inventoryKey)) {
    fail(`checkKey "${inventoryKey}" may only use letters, digits and _ . : -`);
  }

  return {
    inventoryRuleId: inventory[0].id,
    violationRuleId: violation[0].id,
    languages: [...new Set(checked.flatMap((rule) => rule.languages))].sort(),
    // A taint rule may take its sources from another file; the mutant then
    // runs on the whole trial tree instead of the mutated file alone.
    interfile: checked.some((rule) => rule.taint),
  };
}

function checkRule(
  rule: unknown,
  index: number
): { id: string; languages: string[]; taint: boolean } {
  const where = `rule #${index + 1}`;
  if (!isMapping(rule)) fail(`${where} must be a mapping`);
  const id = rule.id;
  if (typeof id !== "string" || id.trim() === "") fail(`${where} needs a string \`id\``);
  const label = `rule "${id}"`;

  if (typeof rule.message !== "string" || rule.message.trim() === "") {
    fail(`${label} needs a string \`message\``);
  }
  if (typeof rule.severity !== "string" || rule.severity.trim() === "") {
    fail(`${label} needs a string \`severity\``);
  }
  const languages = rule.languages;
  if (
    !Array.isArray(languages) ||
    languages.length === 0 ||
    !languages.every((lang): lang is string => typeof lang === "string" && lang.trim() !== "")
  ) {
    fail(`${label} needs a non-empty \`languages\` list of strings`);
  }
  if (rule.metadata !== undefined && !isMapping(rule.metadata)) {
    fail(`${label}: \`metadata\` must be a mapping`);
  }
  if (rule.mode !== undefined && rule.mode !== "taint" && rule.mode !== "search") {
    fail(`${label}: \`mode\` may only be \`taint\` (or the default \`search\`), found "${String(rule.mode)}"`);
  }
  const taint = rule.mode === "taint";
  if (rule.paths !== undefined) checkPaths(rule.paths, label);

  const operatorKeys: string[] = [];
  for (const key of Object.keys(rule)) {
    if (RULE_META_KEYS.has(key)) continue;
    if (TAINT_KEYS.has(key)) {
      if (!taint) fail(`${label}: \`${key}\` needs \`mode: taint\``);
      checkTaintSpec(rule[key], `${label} ${key}`, key === "pattern-propagators");
      continue;
    }
    if (OPERATOR_KEYS.has(key)) {
      operatorKeys.push(key);
      checkOperator(key, rule[key], label);
      continue;
    }
    fail(`${label}: key \`${key}\` is not allowed`);
  }

  if (taint) {
    if (operatorKeys.length > 0) {
      fail(`${label}: a taint rule takes \`pattern-sources\` / \`pattern-sinks\`, not ${operatorKeys.join(", ")}`);
    }
    if (rule["pattern-sources"] === undefined || rule["pattern-sinks"] === undefined) {
      fail(`${label}: a taint rule needs \`pattern-sources\` and \`pattern-sinks\``);
    }
  } else if (operatorKeys.length !== 1) {
    fail(
      `${label} needs exactly one top-level matcher (\`pattern\`, \`pattern-regex\`, \`patterns\` or \`pattern-either\`), found ${operatorKeys.length === 0 ? "none" : operatorKeys.join(", ")}`
    );
  }
  return { id, languages, taint };
}

function checkOperator(key: string, value: unknown, label: string): void {
  if (STRING_PATTERN_KEYS.has(key)) {
    if (typeof value !== "string" || value.trim() === "") fail(`${label}: \`${key}\` must be a non-empty string`);
    return;
  }
  if (key === "patterns" || key === "pattern-either") {
    if (!Array.isArray(value) || value.length === 0) fail(`${label}: \`${key}\` must be a non-empty list`);
    value.forEach((item, index) => checkOperatorItem(item, `${label} ${key}[${index}]`, new Set()));
    return;
  }
  if (key === "metavariable-regex") {
    if (!isMapping(value)) fail(`${label}: \`metavariable-regex\` must be a mapping`);
    checkExactKeys(value, ["metavariable", "regex"], [], `${label} metavariable-regex`);
    if (typeof value.metavariable !== "string" || typeof value.regex !== "string") {
      fail(`${label}: \`metavariable-regex\` needs string \`metavariable\` and \`regex\``);
    }
    return;
  }
  // metavariable-pattern
  if (!isMapping(value)) fail(`${label}: \`metavariable-pattern\` must be a mapping`);
  if (typeof value.metavariable !== "string") fail(`${label}: \`metavariable-pattern\` needs a string \`metavariable\``);
  const inner = Object.keys(value).filter((k) => k !== "metavariable" && k !== "language");
  if (value.language !== undefined && typeof value.language !== "string") {
    fail(`${label}: \`metavariable-pattern.language\` must be a string`);
  }
  if (inner.length !== 1 || !OPERATOR_KEYS.has(inner[0])) {
    fail(`${label}: \`metavariable-pattern\` needs exactly one operator, found ${inner.join(", ") || "none"}`);
  }
  checkOperator(inner[0], value[inner[0]], `${label} metavariable-pattern`);
}

function checkOperatorItem(item: unknown, label: string, extraKeys: Set<string>): void {
  if (!isMapping(item)) fail(`${label} must be a mapping with one operator`);
  const keys = Object.keys(item);
  const operators = keys.filter((key) => OPERATOR_KEYS.has(key));
  const unknown = keys.filter((key) => !OPERATOR_KEYS.has(key) && !extraKeys.has(key));
  if (unknown.length > 0) fail(`${label}: key \`${unknown[0]}\` is not allowed`);
  if (operators.length !== 1) {
    fail(`${label} needs exactly one operator, found ${operators.join(", ") || "none"}`);
  }
  checkOperator(operators[0], item[operators[0]], label);
}

function checkTaintSpec(value: unknown, label: string, propagators: boolean): void {
  if (!Array.isArray(value) || value.length === 0) fail(`${label} must be a non-empty list`);
  value.forEach((item, index) => {
    const itemLabel = `${label}[${index}]`;
    checkOperatorItem(item, itemLabel, TAINT_ITEM_EXTRA_KEYS);
    const mapping = item as Mapping;
    if (propagators && (typeof mapping.from !== "string" || typeof mapping.to !== "string")) {
      fail(`${itemLabel}: a propagator needs string \`from\` and \`to\``);
    }
    if (!propagators && (mapping.from !== undefined || mapping.to !== undefined)) {
      fail(`${itemLabel}: \`from\` / \`to\` belong to \`pattern-propagators\` only`);
    }
  });
}

function checkPaths(paths: unknown, label: string): void {
  if (!isMapping(paths)) fail(`${label}: \`paths\` must be a mapping with \`include\` / \`exclude\``);
  checkExactKeys(paths, [], ["include", "exclude"], `${label} paths`);
  for (const key of ["include", "exclude"] as const) {
    const list = paths[key];
    if (list === undefined) continue;
    if (!Array.isArray(list) || !list.every((entry): entry is string => typeof entry === "string")) {
      fail(`${label}: \`paths.${key}\` must be a list of strings`);
    }
    for (const entry of list) {
      if (!isRepoRelativeGlob(entry)) {
        fail(`${label}: \`paths.${key}\` entry "${entry}" points outside the repo; use a repo-relative glob without \`..\``);
      }
    }
  }
}

function isRepoRelativeGlob(entry: string): boolean {
  const value = entry.trim();
  if (value === "") return false;
  if (value.startsWith("/") || value.startsWith("~") || value.startsWith("\\")) return false;
  if (/^[A-Za-z]:/.test(value)) return false;
  return !value.replace(/\\/g, "/").split("/").some((segment) => segment === "..");
}

function checkExactKeys(value: Mapping, required: string[], optional: string[], label: string): void {
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) fail(`${label}: key \`${key}\` is not allowed`);
  }
  for (const key of required) {
    if (!(key in value)) fail(`${label}: \`${key}\` is required`);
  }
}

/** `fix`, `fix-regex` and `r2c-internal-*` are refused anywhere, `metadata` included. */
function rejectForbiddenKeys(node: unknown, at: string): void {
  if (Array.isArray(node)) {
    node.forEach((item, index) => rejectForbiddenKeys(item, `${at}[${index}]`));
    return;
  }
  if (!isMapping(node)) return;
  for (const [key, value] of Object.entries(node)) {
    const here = at ? `${at}.${key}` : key;
    if (key === "fix" || key === "fix-regex" || key.startsWith("r2c-internal-")) {
      fail(`key \`${key}\` is forbidden (at ${here}): checks never rewrite code and never use internal engine keys`);
    }
    rejectForbiddenKeys(value, here);
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function loadYaml(ruleYaml: string): unknown {
  if (typeof ruleYaml !== "string" || ruleYaml.trim() === "") fail("the rule YAML is empty");
  // uniqueKeys (default) turns a duplicated key into an error instead of a
  // silent last-wins; aliases are capped so a YAML bomb cannot expand.
  const doc = parseDocument(ruleYaml, { uniqueKeys: true, prettyErrors: false });
  if (doc.errors.length > 0) {
    fail(`the rule YAML does not parse: ${doc.errors.map((error) => error.message).join("; ")}`);
  }
  try {
    return doc.toJS({ maxAliasCount: 50 });
  } catch (error) {
    // `toJS` throws on an alias bomb: the YAML is rejected, with the reason.
    fail(`the rule YAML cannot be loaded: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function quotedLiterals(pattern: string): string[] {
  const found: string[] = [];
  const re = /"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|`((?:[^`\\]|\\.)*)`/g;
  for (const match of pattern.matchAll(re)) {
    const literal = match[1] ?? match[2] ?? match[3] ?? "";
    if (NON_LITERAL_STRINGS.has(literal.trim())) continue;
    // A metavariable in quotes (`"$X"`) binds any string: syntax, not a value.
    if (/^\$[A-Z_][A-Z0-9_]*$/.test(literal.trim())) continue;
    found.push(literal);
  }
  return found;
}

function isMapping(value: unknown): value is Mapping {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(reason: string): never {
  throw new RuleSchemaError(reason);
}
