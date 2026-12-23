// @vitest-environment node
/**
 * The strict schema of a compiled rule pair. No binary:
 * `opengrep --validate` runs in tests/checklist-engine/validator.test.ts.
 */
import { describe, expect, it } from "vitest";

import { extractPatternLiterals, parseRulePair } from "@/lib/checklist/compile/rule-schema";

const INVENTORY = `
  - id: k.inventory
    languages: [typescript]
    severity: INFO
    message: handler $FUNC
    pattern: export async function $FUNC(...) { ... }`;

const VIOLATION = `
  - id: k.violation
    languages: [typescript, javascript]
    severity: ERROR
    message: unguarded $FUNC
    patterns:
      - pattern: export async function $FUNC(...) { ... }
      - pattern-not: |
          export async function $FUNC(...) { ... requireAuth(...); ... }`;

const pair = (inventory = INVENTORY, violation = VIOLATION) => `rules:${inventory}${violation}\n`;

function reason(yaml: string): string {
  const result = parseRulePair(yaml);
  if (result.ok) throw new Error("expected a rejection");
  return result.reason;
}

describe("parseRulePair", () => {
  it("accepts a well-formed pair and returns ids, languages, interfile", () => {
    expect(parseRulePair(pair())).toEqual({
      ok: true,
      inventoryRuleId: "k.inventory",
      violationRuleId: "k.violation",
      languages: ["javascript", "typescript"],
      interfile: false,
    });
  });

  it("accepts the rules in either order", () => {
    expect(parseRulePair(`rules:${VIOLATION}${INVENTORY}\n`)).toMatchObject({ ok: true });
  });

  it("marks a taint pair interfile", () => {
    const taint = `
  - id: k.violation
    languages: [typescript]
    severity: ERROR
    message: tainted
    mode: taint
    pattern-sources:
      - pattern: req.body
    pattern-sinks:
      - pattern: db.query(...)
    pattern-propagators:
      - pattern: $TO.push($FROM)
        from: $FROM
        to: $TO`;
    expect(parseRulePair(pair(INVENTORY, taint))).toMatchObject({ ok: true, interfile: true });
  });

  it.each([
    ["empty input", "", /empty/],
    ["broken YAML", "rules: [", /does not parse/],
    ["duplicate keys", pair(INVENTORY.replace("severity: INFO", "severity: INFO\n    severity: ERROR")), /does not parse/],
    ["one rule", `rules:${INVENTORY}\n`, /exactly 2 rules/],
    ["three rules", `rules:${INVENTORY}${VIOLATION}${VIOLATION.replace("k.violation", "k.extra")}\n`, /exactly 2 rules/],
    ["extra top-level key", `${pair()}options: {}\n`, /only `rules:`/],
    ["wrong suffixes", pair(INVENTORY.replace("k.inventory", "k.inv")), /<checkKey>\.inventory/],
    ["different check keys", pair(INVENTORY.replace("k.inventory", "other.inventory")), /share one checkKey/],
    ["fix", pair(INVENTORY, `${VIOLATION}\n    fix: requireAuth()`), /`fix` is forbidden/],
    ["fix-regex", pair(INVENTORY, `${VIOLATION}\n    fix-regex: { regex: a, replacement: b }`), /`fix-regex` is forbidden/],
    ["r2c-internal key, even in metadata", pair(`${INVENTORY}\n    metadata:\n      r2c-internal-project-depends-on: x`), /r2c-internal-project-depends-on/],
    ["unknown rule key", pair(`${INVENTORY}\n    options: { interfile: true }`), /`options` is not allowed/],
    ["unknown operator in patterns", pair(INVENTORY, `${VIOLATION}\n      - focus-metavariable: $FUNC`), /`focus-metavariable` is not allowed/],
    ["mode other than taint", pair(`${INVENTORY}\n    mode: join`), /`mode` may only be `taint`/],
    ["taint keys without taint mode", pair(`${INVENTORY}\n    pattern-sinks:\n      - pattern: x`), /needs `mode: taint`/],
    ["no matcher", pair(INVENTORY.replace(/\n    pattern: .*$/, "")), /exactly one top-level matcher/],
    ["no languages", pair(INVENTORY.replace("languages: [typescript]", "languages: []")), /languages/],
    ["absolute paths", pair(`${INVENTORY}\n    paths:\n      include: ["/etc/**"]`), /outside the repo/],
    ["parent paths", pair(`${INVENTORY}\n    paths:\n      exclude: ["src/../../secret/**"]`), /outside the repo/],
    ["home paths", pair(`${INVENTORY}\n    paths:\n      include: ["~/x/**"]`), /outside the repo/],
  ])("rejects %s", (_name, yaml, expected) => {
    expect(reason(yaml)).toMatch(expected);
  });

  it("accepts repo-relative paths and metavariable operators", () => {
    const inventory = `${INVENTORY}
    paths:
      include: ["src/app/**/route.ts"]
      exclude: ["**/*.test.ts"]`;
    const violation = `${VIOLATION}
      - metavariable-regex:
          metavariable: $FUNC
          regex: ^(GET|POST)$
      - metavariable-pattern:
          metavariable: $FUNC
          pattern-either:
            - pattern: GET
            - pattern: POST`;
    expect(parseRulePair(pair(inventory, violation))).toMatchObject({ ok: true });
  });
});

describe("extractPatternLiterals", () => {
  it("returns quoted literals from code patterns, not ellipsis, metavariables, regexes or messages", () => {
    const yaml = pair(
      INVENTORY.replace("message: handler $FUNC", 'message: "handler named \\"x\\""'),
      `${VIOLATION}
      - pattern-not: requireRole("admin", '$ROLE', "...")
      - pattern-not-regex: '"secret"'`
    );
    expect(parseRulePair(yaml)).toMatchObject({ ok: true });
    expect(extractPatternLiterals(yaml)).toEqual(["admin"]);
  });
});
