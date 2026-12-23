// @vitest-environment node
/**
 * SELF-HOSTING.md → "What the build downloads" tells the operator where the
 * image build and CI download from, and what checks each download. Its rows
 * and its install-script paragraph describe the CI workflow, the Dockerfile
 * and the CLI manifest. These tests read the section and those files together,
 * so a change to one side without the other goes red.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

const ROOT = process.cwd();
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");

const SECTION =
  read("SELF-HOSTING.md").split("\n## What the build downloads\n")[1]?.split("\n## ")[0] ?? "";

type Row = { source: string; what: string; check: string };

/** The table rows under the header and the separator line. */
const ROWS: Row[] = SECTION.split("\n")
  .filter((line) => line.startsWith("| ") && !line.startsWith("| Source "))
  .map((line) => line.split("|").slice(1, -1).map((cell) => cell.trim()))
  .map(([source = "", what = "", check = ""]) => ({ source, what, check }));

/** The text of the section outside the table. */
const PROSE = SECTION.split("\n")
  .filter((line) => line.trim() !== "" && !line.startsWith("|"))
  .join("\n");

const codeSpans = (text: string): string[] => [...text.matchAll(/`([^`]+)`/g)].map((match) => match[1]);
const unique = (values: string[]): string[] => [...new Set(values)].sort();
const row = (matches: (row: Row) => boolean): Row => {
  const found = ROWS.find(matches);
  expect(found, "no row of the table matches").toBeDefined();
  return found as Row;
};

type Step = { run?: string; uses?: string; with?: Record<string, unknown> };
const CI = parseYaml(read(".github/workflows/ci.yml")) as { jobs: Record<string, { steps?: Step[] }> };
const STEPS = Object.values(CI.jobs).flatMap((job) => job.steps ?? []);

/** The shell commands of every `run:` value, split on newlines, operators and braces, without `sudo`. */
const CI_COMMANDS = STEPS.flatMap((step) => (step.run ?? "").split(/\n|&&|\|\||;|\||\{|\}/))
  .map((command) => command.trim().replace(/^sudo\s+/, ""))
  .filter(Boolean);

/** The operands of every CI command that starts with the given words. */
const ciOperands = (words: string): string[] =>
  unique(
    CI_COMMANDS.filter((command) => command.startsWith(`${words} `)).flatMap((command) =>
      command
        .slice(words.length)
        .trim()
        .split(/\s+/)
        .filter((token) => !token.startsWith("-"))
    )
  );

/** The operands of every code span in the text that starts with the given words. */
const docOperands = (text: string, words: string): string[] =>
  unique(
    codeSpans(text)
      .filter((span) => span.startsWith(`${words} `))
      .flatMap((span) => span.slice(words.length).trim().split(/\s+/))
  );

describe("SELF-HOSTING.md: what the build downloads", () => {
  it("has a table where every source names what it gives and what checks it", () => {
    expect(ROWS.length).toBeGreaterThan(5);
    for (const { source, what, check } of ROWS) {
      expect(source, "source").not.toBe("");
      expect(what, `${source}: what`).not.toBe("");
      expect(check, `${source}: check`).not.toBe("");
    }
  });

  it("names only repository files that exist", () => {
    // The source column names hosts, such as `binaries.prisma.sh`.
    const text = [...ROWS.flatMap((candidate) => [candidate.what, candidate.check]), PROSE].join("\n");
    const paths = codeSpans(text).filter((span) =>
      /^(?:[\w.-]+\/)*[\w.-]+\.(?:json|ya?ml|sh)$|^Dockerfile$/.test(span)
    );
    expect(paths).toEqual(
      expect.arrayContaining([
        "docker/agent-clis/package.json",
        "docker/agent-clis/package-lock.json",
        ".github/workflows/ci.yml",
      ])
    );
    for (const path of paths) expect(existsSync(join(ROOT, path)), path).toBe(true);
  });

  it("names the manifest and the lockfile that the image installs the agent CLIs from", () => {
    const clis = row((candidate) => /Claude CLI/.test(candidate.what) && /Codex CLI/.test(candidate.what));
    const named = codeSpans(clis.check).filter((span) => span.startsWith("docker/agent-clis/"));
    expect(named.sort()).toEqual(["docker/agent-clis/package-lock.json", "docker/agent-clis/package.json"]);

    // The image copies the two files the row names, in one instruction.
    const copies = read("Dockerfile")
      .split("\n")
      .filter((line) => /^COPY\s/.test(line.trim()));
    expect(copies.some((line) => named.every((path) => line.includes(path)))).toBe(true);

    // The manifest installs the two CLIs the row names, and nothing else.
    const manifest = JSON.parse(read("docker/agent-clis/package.json")) as {
      dependencies?: Record<string, string>;
    };
    expect(Object.keys(manifest.dependencies ?? {}).sort()).toEqual([
      "@anthropic-ai/claude-code",
      "@openai/codex",
    ]);
  });

  it("says that CI checks the registry signatures, and a CI step runs that check", () => {
    const app = row((candidate) => candidate.source === "npm registry" && /app's dependencies/.test(candidate.what));
    expect(codeSpans(app.check)).toContain("npm audit signatures");
    expect(CI_COMMANDS).toContain("npm audit signatures");
  });

  it("names every package whose install script CI runs, in the table and in the paragraph", () => {
    const rebuilt = ciOperands("npm rebuild");
    expect(rebuilt.length).toBeGreaterThan(0);
    expect(docOperands(ROWS.map((candidate) => candidate.what).join("\n"), "npm rebuild")).toEqual(rebuilt);
    expect(docOperands(PROSE, "npm rebuild")).toEqual(rebuilt);
  });

  it("names every action CI uses", () => {
    const actions = unique(STEPS.flatMap((step) => (step.uses ? [step.uses.split("@")[0]] : [])));
    expect(actions.length).toBeGreaterThan(0);
    const github = row((candidate) => candidate.source === "GitHub" && /actions/.test(candidate.what));
    expect(unique(codeSpans(github.what))).toEqual(actions);
  });

  it("names the Node version that CI downloads through setup-node", () => {
    const versions = unique(
      STEPS.filter((step) => step.uses?.startsWith("actions/setup-node@")).map((step) =>
        String(step.with?.["node-version"])
      )
    );
    expect(versions).toHaveLength(1);
    const node = row((candidate) => codeSpans(candidate.source).includes("actions/setup-node"));
    expect(node.what).toContain(`Node ${versions[0]}`);
  });

  it("names every package that CI installs with apt", () => {
    const packages = ciOperands("apt-get install");
    expect(packages.length).toBeGreaterThan(0);
    const ubuntu = row((candidate) => /Ubuntu package/.test(candidate.source));
    // The row also names `psql`, the program whose absence makes CI install it.
    expect(codeSpans(ubuntu.what)).toEqual(expect.arrayContaining(packages));
  });
});
