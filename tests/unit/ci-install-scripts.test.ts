// @vitest-environment node
/**
 * How CI installs packages. Every install is `npm ci --ignore-scripts` from the
 * lockfile, so no package runs its own install script. The scripts the jobs
 * need run as named steps: `prisma generate` in every Node job, and the native
 * SQLite binding in the jobs whose tests open SQLite. One step checks the
 * registry signatures. Every action is pinned to a commit SHA with its tag in
 * a comment, and the workflow says how to check that the tag gives the SHA.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isScalar, parse as parseYaml, parseDocument, visit } from "yaml";

const SOURCE = readFileSync(join(process.cwd(), ".github/workflows/ci.yml"), "utf8");

type Step = { name?: string; run?: string; uses?: string };
type Job = { steps?: Step[] };
const CI = parseYaml(SOURCE) as { jobs: Record<string, Job> };
const JOBS = Object.entries(CI.jobs);

/** The shell commands of one `run:` value, split on newlines, `&&`, `||`, `;` and `|`. */
const commands = (run: string | undefined): string[] =>
  (run ?? "")
    .split(/\n|&&|\|\||;|\|/)
    .map((command) => command.trim())
    .filter(Boolean);

const isNpmCi = (command: string): boolean => /^npm\s+(ci|clean-install)(\s|$)/.test(command);
const isNpmInstall = (command: string): boolean => /^npm\s+(install|i|add)(\s|$)/.test(command);
const isNpmScript = (command: string): boolean => /^npm\s+run\s/.test(command);

/** The index of the first step of the job with a command that matches. */
const stepIndex = (job: Job, matches: (command: string) => boolean): number =>
  (job.steps ?? []).findIndex((step) => commands(step.run).some(matches));

/** The index of the first step whose whole `run:` is the given command. */
const runIndex = (job: Job, run: string): number =>
  (job.steps ?? []).findIndex((step) => step.run?.trim() === run);

const installJobs = JOBS.filter(([, job]) => stepIndex(job, isNpmCi) >= 0);

describe("CI installs without install scripts", () => {
  it("installs in every Node job", () => {
    expect(installJobs.map(([name]) => name)).toEqual(
      expect.arrayContaining(["lint", "typecheck", "unit", "components", "integration", "db", "migrate-check"])
    );
  });

  it("installs only with `npm ci --ignore-scripts`", () => {
    const installs = JOBS.flatMap(([name, job]) =>
      (job.steps ?? []).flatMap((step) =>
        commands(step.run)
          .filter((command) => isNpmCi(command) || isNpmInstall(command))
          .map((command) => ({ name, command }))
      )
    );
    expect(installs.length).toBeGreaterThan(0);
    for (const { name, command } of installs) {
      expect(isNpmInstall(command), `${name}: ${command}`).toBe(false);
      expect(command.split(/\s+/), `${name}: ${command}`).toContain("--ignore-scripts");
    }
  });

  it.each(installJobs.map(([name]) => name))(
    "job %s runs `npx prisma generate` after the install and before its npm scripts",
    (name) => {
      const job = CI.jobs[name];
      const install = stepIndex(job, isNpmCi);
      const generate = runIndex(job, "npx prisma generate");
      expect(generate).toBeGreaterThan(install);
      const script = stepIndex(job, isNpmScript);
      if (script >= 0) expect(generate).toBeLessThan(script);
    }
  );

  it.each(["unit", "integration", "db"])(
    "job %s rebuilds better-sqlite3 after the install and before its tests",
    (name) => {
      const job = CI.jobs[name];
      const rebuild = runIndex(job, "npm rebuild better-sqlite3");
      expect(rebuild).toBeGreaterThan(stepIndex(job, isNpmCi));
      expect(rebuild).toBeLessThan(stepIndex(job, (command) => /^npm\s+run\s+test:/.test(command)));
    }
  );

  it("checks the registry signatures in exactly one step, in the lint job after the install", () => {
    const checks = JOBS.flatMap(([name, job]) =>
      (job.steps ?? []).filter((step) => step.run?.trim() === "npm audit signatures").map(() => name)
    );
    expect(checks).toEqual(["lint"]);
    expect(runIndex(CI.jobs.lint, "npm audit signatures")).toBeGreaterThan(stepIndex(CI.jobs.lint, isNpmCi));
  });
});

describe("CI pins its actions", () => {
  const pins: Array<{ uses: string; comment: string }> = [];
  visit(parseDocument(SOURCE), {
    Pair(_, pair) {
      if (isScalar(pair.key) && pair.key.value === "uses" && isScalar(pair.value)) {
        pins.push({ uses: String(pair.value.value), comment: (pair.value.comment ?? "").trim() });
      }
    },
  });

  it("pins every action to a commit SHA, with the tag in a comment", () => {
    expect(pins.length).toBeGreaterThan(0);
    for (const { uses, comment } of pins) {
      expect(uses).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
      expect(comment, uses).toMatch(/^v\d+\.\d+\.\d+$/);
    }
  });

  it("says, above the jobs, how to check that each tag gives its SHA", () => {
    const jobsAt = SOURCE.search(/^jobs:/m);
    for (const { uses, comment } of pins) {
      const repo = uses.split("@")[0];
      const check = `gh api repos/${repo}/commits/${comment} --jq .sha`;
      const at = SOURCE.indexOf(check);
      expect(at, check).toBeGreaterThanOrEqual(0);
      expect(at, check).toBeLessThan(jobsAt);
    }
  });
});
