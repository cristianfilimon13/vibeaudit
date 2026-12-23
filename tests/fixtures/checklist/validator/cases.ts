/**
 * Validator candidates against `./repo` (3 guarded routes,
 * 1 without the guard). Each rejected candidate names the step that must
 * reject it; `good` passes with `mutantDetected: true`.
 */
import type { CompileCandidate, ValidationResult } from "@/lib/checklist/compile/validator";

export const CHECK_KEY = "sec-api-auth";

const INVENTORY_RULE = `
  - id: ${CHECK_KEY}.inventory
    languages: [typescript]
    severity: INFO
    message: API route handler $FUNC
    paths:
      include: ["src/app/api/**/route.ts"]
    pattern: |
      export async function $FUNC(...) { ... }
`;

const GOOD_VIOLATION_RULE = `
  - id: ${CHECK_KEY}.violation
    languages: [typescript]
    severity: ERROR
    message: API route handler $FUNC does not call requireAuth
    paths:
      include: ["src/app/api/**/route.ts"]
    patterns:
      - pattern: |
          export async function $FUNC(...) { ... }
      - pattern-not: |
          export async function $FUNC(...) { ... requireAuth(...); ... }
      - pattern-not: |
          export async function $FUNC(...) { ... $X = await requireAuth(...); ... }
`;

export const GOOD_RULE = `rules:${INVENTORY_RULE}${GOOD_VIOLATION_RULE}`;

/** Same pair plus a no-op negative that carries the literal "admin". */
export const LITERAL_RULE = `${GOOD_RULE}      - pattern-not: |
          export async function $FUNC(...) { ... requireAuth($REQ, "admin"); ... }
`;

/** Violation that can never fire on a missing guard: nothing calls eval. */
const BLIND_RULE = `rules:${INVENTORY_RULE}
  - id: ${CHECK_KEY}.violation
    languages: [typescript]
    severity: ERROR
    message: eval in handler $FUNC
    paths:
      include: ["src/app/api/**/route.ts"]
    patterns:
      - pattern-inside: |
          export async function $FUNC(...) { ... }
      - pattern: eval(...)
`;

/** Violation not scoped to the inventory: also matches src/lib/items.ts. */
const MISMATCH_RULE = `rules:${INVENTORY_RULE}
  - id: ${CHECK_KEY}.violation
    languages: [typescript]
    severity: ERROR
    message: unscoped data access
    pattern: $DB.item.findMany()
`;

const ZERO_RULE = GOOD_RULE.split("src/app/api/**/route.ts").join("src/app/admin/**/route.ts");

const INVALID_PATTERN_RULE = `rules:
  - id: ${CHECK_KEY}.inventory
    languages: [typescript]
    severity: INFO
    message: handler
    pattern: "export async function $FUNC(... {"
${GOOD_VIOLATION_RULE}`;

const FIX_RULE = `${GOOD_RULE}    fix: "await requireAuth(req);"
`;

export const USERS_ROUTE = "src/app/api/users/route.ts";
export const HEALTH_ROUTE = "src/app/api/health/route.ts";

const GUARD_REMOVED = {
  file: USERS_ROUTE,
  find: "  const session = await requireAuth(req);\n",
  replace: '  const session = { userId: "anonymous" };\n',
};

export function baseCandidate(overrides: Partial<CompileCandidate> = {}): CompileCandidate {
  return {
    checkKey: CHECK_KEY,
    origin: "CATALOG",
    class: "COMPILED",
    ruleYaml: GOOD_RULE,
    question: null,
    elementSource: { kind: "glob", pattern: "src/app/api/**/route.ts", countAtCompile: 0 },
    mutant: GUARD_REMOVED,
    criterionKind: "criterion",
    citations: [],
    allowedLiterals: [],
    extraCleanCases: [],
    ...overrides,
  };
}

export type ValidatorCase = {
  name: string;
  candidate: CompileCandidate;
  rejectedBy: ValidationResult["rejectedBy"];
};

/** The five candidates of the task, plus one per remaining rejection step. */
export const REJECTED_CASES: ValidatorCase[] = [
  {
    name: "mutant not detected",
    candidate: baseCandidate({ ruleYaml: BLIND_RULE }),
    rejectedBy: "MUTANT_NOT_DETECTED",
  },
  {
    name: "violation outside the inventory",
    candidate: baseCandidate({ ruleYaml: MISMATCH_RULE }),
    rejectedBy: "RULE_PAIR_MISMATCH",
  },
  {
    name: "value instead of criterion",
    candidate: baseCandidate({ criterionKind: "value" }),
    rejectedBy: "VALUE_NOT_CRITERION",
  },
  {
    name: "fake citation",
    candidate: baseCandidate({
      origin: "INVARIANT",
      citations: [{ file: "docs/INVARIANTS.md", line: 3, quote: "Every route is rate limited." }],
    }),
    rejectedBy: "NO_SOURCE",
  },
  {
    name: "fix key",
    candidate: baseCandidate({ ruleYaml: FIX_RULE }),
    rejectedBy: "SCHEMA",
  },
  {
    name: "pattern that does not parse",
    candidate: baseCandidate({ ruleYaml: INVALID_PATTERN_RULE }),
    rejectedBy: "OPENGREP_VALIDATE",
  },
  {
    name: "inventory bound to nothing",
    candidate: baseCandidate({ ruleYaml: ZERO_RULE }),
    rejectedBy: "ZERO_ELEMENTS",
  },
  {
    name: "mutant on an element that already fails",
    candidate: baseCandidate({
      mutant: { file: HEALTH_ROUTE, find: "{ ok: true }", replace: "{ ok: false }" },
    }),
    rejectedBy: "MUTANT_NOT_DETECTED",
  },
];

export const REAL_CITATION = {
  file: "docs/INVARIANTS.md",
  line: 3,
  quote: "calls `requireAuth` before it touches data",
};
