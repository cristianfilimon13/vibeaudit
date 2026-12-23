// @vitest-environment node
/**
 * Regression pins for doc findings that a machine can check. Each one was a
 * doc that disagreed with the code: a default, an error message, a folder the
 * fork lacks, a word for a cap. The docs say what the code does only while a
 * test compares them.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { validateEnv } from "@/lib/env";

const REPO = resolve(__dirname, "../../..");
const read = (file: string) => readFileSync(join(REPO, file), "utf8");
const ENV_EXAMPLE = read(".env.example");
const SELF_HOSTING = read("SELF-HOSTING.md");
const STACK_FILE = "docker-compose.prod.services.yml";
const STACK_TEXT = read(STACK_FILE);
const PROD_FILE = "docker-compose.prod.yml";

/** The value the app gets for `key` when the env does not set it. */
function appDefault(key: string): unknown {
  const saved = process.env;
  process.env = { ...saved };
  delete process.env[key];
  try {
    // Under NODE_ENV=test, validateEnv parses the env again on every call.
    return (validateEnv() as Record<string, unknown>)[key];
  } finally {
    process.env = saved;
  }
}

/**
 * Keys whose default is not in the env schema: the code line that applies it.
 * The line must exist, and must hold the documented value.
 */
const DEFAULTS_OUTSIDE_THE_SCHEMA: Record<string, { file: string; code: string }> = {
  LOG_LEVEL: { file: "src/lib/logger.ts", code: 'process.env.LOG_LEVEL || "info"' },
  CLONE_BASE_DIR: { file: "src/lib/repo/base-dir.ts", code: ': "./repos")' },
  AUDIT_SDK_MAX_TURNS: { file: "src/lib/audit/runner.ts", code: "domainValue ?? globalValue ?? 60" },
  CLAUDE_CLI_PATH: { file: "src/lib/audit/claude-cli-client.ts", code: 'env.CLAUDE_CLI_PATH || "claude"' },
  CLAUDE_CLI_MODEL: { file: "src/lib/audit/claude-cli-client.ts", code: 'env.CLAUDE_CLI_MODEL || "sonnet"' },
  CLAUDE_CLI_MAX_TURNS: { file: "src/lib/audit/claude-cli-client.ts", code: "env.CLAUDE_CLI_MAX_TURNS ?? 25" },
  CODEX_CLI_MODEL: { file: "src/lib/audit/codex-cli-client.ts", code: 'env.CODEX_CLI_MODEL || "gpt-5.4"' },
  CODEX_CLI_REASONING_EFFORT: {
    file: "src/lib/audit/codex-cli-client.ts",
    code: 'env.CODEX_CLI_REASONING_EFFORT || "high"',
  },
  OPENGREP_BIN: { file: "src/lib/checklist/opengrep/run.ts", code: 'OPENGREP_SYSTEM_PATH = "/usr/local/bin/opengrep"' },
};

/** Keys whose `Default:` is a sentence, not a value: nothing to compare. */
const PROSE_DEFAULTS = new Set([
  "SOURCE_CODE_URL", // the upstream VibeAudit repo
  "AUDIT_USE_CLI", // unset (claude_cli)
  "CLAUDE_CONFIG_DIR", // the CLI's own folder
  "CODEX_CLI_PATH", // the usual install paths, then codex on PATH
  "LOG_TO_FILE", // console only
]);

/** `${KEY:-default}` in the self-hosted stack. */
function composeDefault(key: string): string | undefined {
  return new RegExp(`\\$\\{${key}:-([^}]*)\\}`).exec(STACK_TEXT)?.[1];
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** True when the documented default is what the code uses. */
function sameAsCode(key: string, documented: string): boolean {
  const outside = DEFAULTS_OUTSIDE_THE_SCHEMA[key];
  if (outside) {
    const holdsValue = new RegExp(`(^|\\W)${escapeRegExp(documented)}(\\W|$)`).test(outside.code);
    return holdsValue && read(outside.file).includes(outside.code);
  }
  const value = appDefault(key);
  if (value === undefined) return composeDefault(key) === documented;
  if (typeof value === "number") return value === Number(documented);
  return String(value) === documented;
}

type Comparison = { key: string; documented: string; same: boolean };

/** Each `Default: X` in the env template, with the key it sits above. */
function envExampleDefaults(): Comparison[] {
  const compared: Comparison[] = [];
  let block: string[] = [];
  for (const line of ENV_EXAMPLE.split("\n")) {
    const match = /^(?:# )?([A-Z][A-Z0-9_]+)="(.*)"$/.exec(line);
    if (match) {
      const [, key, shown] = match;
      const text = block.join(" ");
      // A default with spaces is the shown value: "Default: VibeAudit <…>."
      const documented = text.includes(`Default: ${shown}`)
        ? shown
        : /Default: (\S+?)[.,]?(?=\s|$)/.exec(text)?.[1];
      // NODE_ENV picks how validateEnv runs: unsetting it here leaves test mode.
      if (documented && key !== "NODE_ENV" && !PROSE_DEFAULTS.has(key)) {
        // "Default: unset" says the app has no value, like "blank" in SELF-HOSTING.md.
        const same =
          documented === "unset" ? appDefault(key) === undefined : sameAsCode(key, documented);
        compared.push({ key, documented, same });
      }
      block = [];
    } else if (line.startsWith("#")) {
      block.push(line.slice(1).trim());
    } else {
      block = [];
    }
  }
  return compared;
}

describe("doc defaults agree with the code", () => {
  it("each `Default:` in .env.example is the default the app uses", () => {
    const compared = envExampleDefaults();

    expect(compared.length).toBeGreaterThanOrEqual(15);
    expect(compared.filter((row) => !row.same)).toEqual([]);
  });

  it("the Default column of SELF-HOSTING.md's optional settings is the default the app uses", () => {
    const section = SELF_HOSTING.split("### Optional, the ones you are most likely to set")[1].split("\n### ")[0];
    const rows = [...section.matchAll(/^\| `([A-Z][A-Z0-9_]+)` \| (.+?) \|/gm)].map(([, key, cell]) => ({
      key,
      cell: cell.trim(),
    }));
    expect(rows.length).toBeGreaterThanOrEqual(10);

    const mismatched: string[] = [];
    let compared = 0;
    for (const { key, cell } of rows) {
      const literal = /^`([^`]+)`$/.exec(cell)?.[1];
      if (literal !== undefined) {
        compared += 1;
        if (!sameAsCode(key, literal)) mismatched.push(`${key}: ${cell}`);
      } else if (cell === "blank") {
        compared += 1;
        if (appDefault(key) !== undefined) mismatched.push(`${key}: blank, the app has ${String(appDefault(key))}`);
      }
    }

    expect(compared).toBeGreaterThanOrEqual(10);
    expect(mismatched).toEqual([]);
  });

  // Whole words, so "scrolling" in a doc never trips the pin. The UI copy is
  // pinned on the rendered components: tests/components/cap-wording.test.tsx
  // and the new-project form test (tests/components/redesign/projects/new/).
  it("calls the project cap a 30-day cap in the docs, never rolling or monthly", () => {
    for (const text of [ENV_EXAMPLE, SELF_HOSTING, read("README.md")]) {
      expect(text).not.toMatch(/\bmonthly\b/i);
      expect(text).not.toMatch(/\brolling\b/i);
    }
    expect(ENV_EXAMPLE).toMatch(/30-day cap/);
    expect(SELF_HOSTING).toMatch(/30-day spend cap/);
  });
});

describe("the troubleshooting table quotes errors that exist", () => {
  const table = SELF_HOSTING.split("## Troubleshooting")[1].split("\n## ")[0];
  const rows = [...table.matchAll(/^\| (.+?) \| (.+) \|$/gm)]
    .map(([, symptom, fix]) => ({ symptom, fix }))
    .filter(({ symptom }) => symptom !== "Symptom" && !/^-+$/.test(symptom));
  const quoted = rows.flatMap(({ symptom }) => [...symptom.matchAll(/`([^`]+)`/g)].map(([, text]) => text));

  const STACK = parseYaml(STACK_TEXT, { merge: true }) as {
    services: Record<string, { env_file?: unknown }>;
    volumes: Record<string, { name?: string } | null>;
  };
  const PROD = parseYaml(read(PROD_FILE), { merge: true }) as {
    services?: Record<string, { env_file?: unknown }>;
  };
  const services = Object.keys(STACK.services);
  const envFiles = JSON.stringify([STACK.services, PROD.services ?? {}]);
  const volumeNames = Object.values(STACK.volumes).map((volume) => interpolateDefault(volume?.name ?? ""));

  function interpolateDefault(value: string): string {
    return value.replace(/\$\{[A-Z0-9_]+:-([^}]*)\}/g, "$1");
  }

  /** "..." and "…" in a quote stand for a value the message fills in. */
  const asPattern = (text: string) =>
    new RegExp(
      text
        .split(/\.\.\.|…/)
        .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
        .join(".+?")
    );

  // Each quoted symptom is a message from our code, a compose or Postgres
  // message about a name our files set, or a service name.
  const FROM_OUR_CODE: Record<string, string> = {
    "set FS_PROJECT_ROOT (run scripts/init-env.sh)": STACK_FILE,
    "Path ... resolves outside the filesystem project root": "src/lib/audit/tools/path-guard.ts",
  };
  const FROM_COMPOSE_OR_POSTGRES: Record<string, () => boolean> = {
    "couldn't find env file": () => envFiles.includes(".env.production"),
    "stat …/.env.production: no such file or directory": () => envFiles.includes(".env.production"),
    'external volume "vibeaudit-selfhost_data" not found': () => volumeNames.includes("vibeaudit-selfhost_data"),
    "password authentication failed": () => services.includes("migrate") && services.includes("db"),
  };

  it("knows where every quoted symptom comes from", () => {
    expect(quoted.length).toBeGreaterThanOrEqual(6);
    const unknown = quoted.filter(
      (text) => !(text in FROM_OUR_CODE) && !(text in FROM_COMPOSE_OR_POSTGRES) && !services.includes(text)
    );
    expect(unknown).toEqual([]);
  });

  it.each(Object.entries(FROM_OUR_CODE))("finds %s in %s", (text, file) => {
    expect(quoted).toContain(text);
    expect(read(file)).toMatch(asPattern(text));
  });

  it.each(Object.keys(FROM_COMPOSE_OR_POSTGRES))("ties %s to a name the stack sets", (text) => {
    expect(quoted).toContain(text);
    expect(FROM_COMPOSE_OR_POSTGRES[text]()).toBe(true);
  });

  it("sends the FS_PROJECT_ROOT error to FS_PROJECT_ROOT, not to a missing env file", () => {
    const row = rows.find(({ symptom }) => symptom.includes("set FS_PROJECT_ROOT"));
    expect(row?.fix).toMatch(/`FS_PROJECT_ROOT` is empty/);
    const missingFile = rows.find(({ symptom }) => symptom.includes("couldn't find env file"));
    expect(missingFile?.symptom).not.toContain("FS_PROJECT_ROOT");
  });
});

describe("the docs point only at what the fork has", () => {
  it("names no golden/ fixture: the fork does not ship it", () => {
    expect(existsSync(join(REPO, "golden"))).toBe(false);
    const guides = [
      ...readdirSync(REPO).filter((name) => name.endsWith(".md")),
      ...readdirSync(join(REPO, "docs/00_reference"))
        .filter((name) => name.endsWith(".md"))
        .map((name) => `docs/00_reference/${name}`),
    ];
    expect(guides).toContain("CONTRIBUTING.md");
    for (const guide of guides) {
      expect(read(guide), guide).not.toMatch(/golden\//);
    }
  });
});

describe("the AUTH_SECRET check before an update names what a new secret breaks", () => {
  // The tests here change env keys for a moment. Each key must end as it started: a key that
  // was unset stays unset, not the string "undefined".
  const touched = ["AUTH_SECRET", "ANTHROPIC_KEY_ENCRYPTION_KEY"];
  let before: Record<string, string | undefined> = {};
  beforeEach(() => {
    before = Object.fromEntries(touched.map((key) => [key, process.env[key]]));
  });
  afterEach(() => {
    for (const key of touched) {
      expect(key in process.env, `${key} is set`).toBe(before[key] !== undefined);
      expect(process.env[key] === before[key], `${key} has its old value`).toBe(true);
    }
  });

  it("names the Resend API key saved in Settings, which a new AUTH_SECRET makes unreadable", async () => {
    const { encryptInstanceSecret, decryptInstanceSecret } = await import(
      "@/lib/crypto/instance-secret-encryption"
    );
    const saved = process.env.AUTH_SECRET;
    try {
      process.env.AUTH_SECRET = "old-instance-auth-secret-at-least-32-chars";
      const stored = encryptInstanceSecret("resend-key-saved-in-settings");
      process.env.AUTH_SECRET = "new-instance-auth-secret-at-least-32-chars";
      expect(() => decryptInstanceSecret(stored)).toThrow();
    } finally {
      process.env.AUTH_SECRET = saved;
    }

    const check = SELF_HOSTING.split("\n").find((line) =>
      line.startsWith("- `AUTH_SECRET` has at least 32 characters")
    );
    expect(check).toBeDefined();
    expect(check).toContain("Resend API key saved in Settings");
  });

  it("names the Resend key as the one Settings secret AUTH_SECRET protects, in the table and the template", async () => {
    // The Anthropic key saved in Settings has its own key: a new AUTH_SECRET leaves it readable.
    const { encryptAnthropicKey, decryptAnthropicKey } = await import(
      "@/lib/crypto/anthropic-key-encryption"
    );
    // vi.unstubAllEnvs deletes a key that was unset before the stub.
    try {
      vi.stubEnv("ANTHROPIC_KEY_ENCRYPTION_KEY", "a".repeat(64));
      vi.stubEnv("AUTH_SECRET", "old-instance-auth-secret-at-least-32-chars");
      const stored = encryptAnthropicKey("sk-ant-saved-in-settings");
      vi.stubEnv("AUTH_SECRET", "new-instance-auth-secret-at-least-32-chars");
      expect(decryptAnthropicKey(stored)).toBe("sk-ant-saved-in-settings");
    } finally {
      vi.unstubAllEnvs();
    }

    const row = SELF_HOSTING.split("\n").find((line) => line.startsWith("| `AUTH_SECRET` |"));
    expect(row).toBeDefined();
    expect(row).toContain("Resend API key saved in Settings");
    expect(row).not.toContain("secrets saved in Settings");

    // The comment block right above AUTH_SECRET=, read as one sentence.
    const lines = ENV_EXAMPLE.split("\n");
    const at = lines.findIndex((line) => line.startsWith("AUTH_SECRET="));
    let first = at;
    while (first > 0 && lines[first - 1].startsWith("#")) first -= 1;
    const comment = lines
      .slice(first, at)
      .map((line) => line.replace(/^#\s?/, ""))
      .join(" ");
    // Booleans, so a failure does not print the template.
    expect(at > 0, "AUTH_SECRET= line").toBe(true);
    expect(comment.includes("Resend API key saved in Settings"), "names the Resend key").toBe(true);
    expect(comment.includes("secrets saved in Settings"), "no 'secrets saved in Settings'").toBe(false);
  });
});

describe("the maintenance window before a signature change says what a stop leaves behind", () => {
  const section = SELF_HOSTING.slice(
    SELF_HOSTING.indexOf("### Signed queue jobs"),
    SELF_HOSTING.indexOf("\n### ", SELF_HOSTING.indexOf("### Signed queue jobs") + 1)
  );
  const step = (n: number) => {
    const start = section.indexOf(`\n${n}. `);
    const next = section.indexOf(`\n${n + 1}. `, start);
    return section.slice(start, next === -1 ? section.indexOf("\n\nThe `watchdog`", start) : next);
  };

  it("names both queues whose job keeps its lock after the stop, for 4 to 8 hours", () => {
    // audit-runs and prompt-generation run with an 8-hour lock and no stalled retry. BullMQ
    // renews the lock first at 2 to 4 hours, so a stop can leave only about 4 hours of it.
    for (const queue of ["`audit-runs`", "`prompt-generation`"]) {
      expect(step(6)).toContain(queue);
    }
    expect(step(6)).toContain("4 to 8 hours");
    expect(step(6)).not.toContain("well inside the 8 hours");
    // With no worker running, nothing moves a job whose lock ended.
    expect(step(6)).not.toContain("wait until the lock ends");
  });

  it("never starts the old worker again while such a job is there, and lets the other jobs cross", () => {
    // The old worker fails that job when its lock ends and marks its run FAILED.
    expect(step(6)).toContain("Do not start the old `worker` again");
    expect(step(6)).toContain("even if other counts are not 0");
    expect(step(6)).toContain("go back to step 2");
  });

  it("skips Update steps 2 and 3, with the reason Update step 2 really has", () => {
    expect(step(7)).toContain("Skip its steps 2 and 3");
    expect(step(7)).toContain("Update step 2 waits until no run is in progress");
    expect(step(7)).not.toContain("they stop the old `web` and `worker`");
  });

  it("keeps the backup before the git pull: no early Update step 1", () => {
    // The backup writes the running commit into the .commit file; after an early pull it
    // would name the new release on a dump with the old schema.
    expect(section).not.toContain("Update step 1 before step 1 here");
  });

  it("puts the end of the downtime at the start of the new stack, not at step 7", () => {
    expect(step(1)).not.toContain("until step 7");
    expect(step(1)).toContain("step 4 of [Update](#update)");
  });

  it("says that a run with no recovery left ends FAILED, in the watchdog's own words", async () => {
    // The watchdog puts a run back on its queue only while the run has a recovery left.
    // An old job from the third re-queue of the old watchdog leaves its run with none.
    // The behavior itself is pinned in tests/unit/lib/watchdog-worker.test.ts
    // ("marks confirmed stuck runs FAILED after max retries"); this test pins the runbook text.
    const { WATCHDOG_MAX_RETRIES } = await import("@/lib/watchdog-constants");
    const after = section.slice(section.indexOf("If a run still has an old job after the update"));
    const words = ["zero", "one", "two", "three", "four", "five"][WATCHDOG_MAX_RETRIES];
    expect(after).toContain(`one of the run's ${words} recoveries`);
    expect(after).toContain(`A run that has used its ${words} recoveries`);
    expect(after).toContain("`Watchdog: max retries exceeded`");
    // A FAILED run is terminal: `continue` refuses it, so the operator starts a new run.
    expect(after).toContain("Start a new audit of that project");
  });
});
