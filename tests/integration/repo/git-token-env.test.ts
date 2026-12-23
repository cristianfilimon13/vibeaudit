// @vitest-environment node
/**
 * The GitHub token reaches git as an HTTP header, through the environment of
 * the one network command, never inside a URL. These cases run the real git
 * binary through the real simple-git, against a local bare repository and a
 * local HTTP server that refuses every request: no network.
 *
 * Every git process runs in a scrubbed environment with a private HOME. That
 * HOME's git config names a fake credential helper that logs each call and
 * answers with a login: it stands in for the operator's own saved GitHub
 * login (osxkeychain, `store`, Git Credential Manager).
 */
import { execFileSync } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { cloneRepo, fetchLatest, listRemoteBranches, networkGit } from "@/lib/github/repo-manager";

import { scrubProcessEnv } from "../../scrubbed-env";

const TOKEN = "ghs_TEST";
const BASIC = Buffer.from(`x-access-token:${TOKEN}`).toString("base64");

let restoreEnv: () => Promise<void>;
let root: string;
let cloneBase: string;
let bareUrl: string;
let helperLog: string;
let refusingServer: Server;
let refusingUrl: string;

// Setup commands only: no user config, so they never see the fake helper.
function setupGit(cwd: string, ...args: string[]): string {
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  return execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
}

async function filesUnder(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true });
  const files: string[] = [];
  for (const entry of entries) {
    const path = join(dir, entry);
    if ((await lstat(path)).isFile()) files.push(path);
  }
  return files;
}

async function expectNoTokenUnder(dir: string): Promise<void> {
  const files = await filesUnder(dir);
  expect(files.length).toBeGreaterThan(0);
  for (const file of files) {
    const text = (await readFile(file)).toString("latin1");
    expect(text, file).not.toContain(TOKEN);
    expect(text, file).not.toContain(BASIC);
    expect(text, file).not.toContain("x-access-token");
  }
}

async function helperCalls(): Promise<string[]> {
  const text = await readFile(helperLog, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  return text.split("\n").filter(Boolean);
}

beforeAll(async () => {
  restoreEnv = await scrubProcessEnv();
  root = await mkdtemp(join(tmpdir(), "vibeaudit-git-token-env-"));
  cloneBase = join(root, "clones");

  const work = join(root, "work");
  await mkdir(work);
  setupGit(work, "init", "-q", "-b", "main");
  await writeFile(join(work, "README.md"), "hello\n");
  setupGit(work, "add", "README.md");
  setupGit(work, "commit", "-q", "-m", "initial");
  const bare = join(root, "origin.git");
  setupGit(root, "clone", "-q", "--bare", work, bare);
  bareUrl = `file://${bare}`;

  // Every request gets a 401, as GitHub answers an expired or revoked token.
  refusingServer = createServer((_request, response) => {
    response.writeHead(401, { "WWW-Authenticate": 'Basic realm="GitHub"' });
    response.end();
  });
  await new Promise<void>((resolve) => refusingServer.listen(0, "127.0.0.1", resolve));
  const { port } = refusingServer.address() as AddressInfo;
  refusingUrl = `http://127.0.0.1:${port}/owner/repo.git`;

  // The operator's saved login: a helper for every URL, and one for this host.
  helperLog = join(root, "helper.log");
  const helper = join(root, "credential-helper.sh");
  await writeFile(
    helper,
    [
      "#!/bin/sh",
      `echo "$1" >> '${helperLog}'`,
      'if [ "$1" = get ]; then echo username=hostuser; echo password=hostpass; fi',
      "",
    ].join("\n")
  );
  await chmod(helper, 0o755);
  const home = process.env.HOME;
  if (!home) throw new Error("scrubProcessEnv gives every test a private HOME");
  await writeFile(
    join(home, ".gitconfig"),
    [
      "[credential]",
      `\thelper = ${helper}`,
      `[credential "http://127.0.0.1:${port}"]`,
      `\thelper = ${helper}`,
      "",
    ].join("\n")
  );

  // Variables a developer shell often holds. simple-git rejects a guarded
  // variable handed to it by name, so the network instance must drop them.
  process.env.GIT_EDITOR = "true";
  process.env.PAGER = "cat";
  process.env.CLONE_BASE_DIR = cloneBase;
});

afterAll(async () => {
  await new Promise<void>((resolve) => refusingServer.close(() => resolve()));
  await rm(root, { recursive: true, force: true });
  await restoreEnv();
});

describe("the token reaches git only through the environment", () => {
  it("git reads the authorization header from the network instance's environment", async () => {
    const value = await networkGit(root, TOKEN).raw([
      "config",
      "--get",
      "http.https://github.com/.extraheader",
    ]);

    expect(value.trim()).toBe(`Authorization: Basic ${BASIC}`);
  });

  it("a clone keeps the plain URL as origin and the token in no file", async () => {
    await cloneRepo({ projectId: "proj-ok", url: bareUrl, branch: "main", pat: TOKEN });

    const target = join(cloneBase, "proj-ok");
    expect(setupGit(target, "config", "--get", "remote.origin.url")).toBe(bareUrl);
    expect(setupGit(target, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
    await expectNoTokenUnder(target);
  });
});

describe("a token GitHub refuses", () => {
  it("never reaches the operator's credential helper, on clone, fetch or ls-remote", async () => {
    await expect(
      cloneRepo({ projectId: "proj-refused", url: refusingUrl, branch: "main", pat: TOKEN })
    ).rejects.toThrow();
    await cloneRepo({ projectId: "proj-fetch", url: bareUrl, branch: "main", pat: TOKEN });
    await expect(
      fetchLatest({ projectId: "proj-fetch", url: refusingUrl, branch: "main", pat: TOKEN })
    ).rejects.toThrow();
    await expect(listRemoteBranches({ url: refusingUrl, pat: TOKEN })).rejects.toThrow();

    // No `get` hands the login to git, and no `erase` deletes it.
    expect(await helperCalls()).toEqual([]);
  });

  it("fails with a message that says GitHub rejected the token, on clone, fetch and ls-remote", async () => {
    await cloneRepo({ projectId: "proj-message", url: bareUrl, branch: "main", pat: TOKEN });
    const commands = [
      () =>
        cloneRepo({ projectId: "proj-message-clone", url: refusingUrl, branch: "main", pat: TOKEN }),
      () => fetchLatest({ projectId: "proj-message", url: refusingUrl, branch: "main", pat: TOKEN }),
      () => listRemoteBranches({ url: refusingUrl, pat: TOKEN }),
    ];

    for (const command of commands) {
      const error = await command().then(
        () => null,
        (rejection: unknown) => rejection
      );
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toMatch(/GitHub rejected the token/);
      expect((error as Error).message).not.toMatch(/Username|terminal prompts/);
    }
  });

  it("a failed fetch leaves the token in no file of the clone", async () => {
    await cloneRepo({ projectId: "proj-fetch-files", url: bareUrl, branch: "main", pat: TOKEN });

    await expect(
      fetchLatest({ projectId: "proj-fetch-files", url: refusingUrl, branch: "main", pat: TOKEN })
    ).rejects.toThrow();

    const target = join(cloneBase, "proj-fetch-files");
    expect(setupGit(target, "config", "--get", "remote.origin.url")).toBe(refusingUrl);
    await expectNoTokenUnder(target);
  });
});
