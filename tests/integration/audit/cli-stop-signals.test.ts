// @vitest-environment node
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { isAlive, killIfAlive, waitUntil } from "./fixtures/process-helpers";

/**
 * A stop signal to a real worker or server process must end the CLI groups it
 * spawned, even a CLI and a forked tool that both ignore SIGTERM. The harness
 * (fixtures/cli-stop-harness.ts) installs the real handlers; the unit tests
 * replace `process.exit` and `process.kill`, so only a real process shows
 * whether the kill runs before the process ends.
 */

const ROOT = resolve(__dirname, "../../..");
const HARNESS = join(__dirname, "fixtures", "cli-stop-harness.ts");

type ExitResult = { code: number | null; signal: NodeJS.Signals | null };

interface Started {
  harness: ChildProcessWithoutNullStreams;
  exit: Promise<ExitResult>;
  cli: number;
  tool: number;
}

async function startHarness(mode: "worker" | "server"): Promise<Started> {
  const harness = spawn(process.execPath, ["--import", "tsx", HARNESS, mode], {
    cwd: ROOT,
    // Only what the imported modules need: no secrets of this test process.
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      NODE_ENV: "test",
      DATABASE_URL: process.env.DATABASE_URL,
      AUTH_SECRET: process.env.AUTH_SECRET,
      QUEUE_SIGNING_ENFORCE: "false",
    },
  });
  harness.stdin.end();
  const exit = new Promise<ExitResult>((resolveExit) => {
    harness.once("exit", (code, signal) => resolveExit({ code, signal }));
  });

  const pids = await new Promise<{ cli: number; tool: number }>((resolveReady, reject) => {
    let stdout = "";
    let stderr = "";
    harness.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      const match = /^READY (.+)$/m.exec(stdout);
      if (match) resolveReady(JSON.parse(match[1]) as { cli: number; tool: number });
    });
    harness.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    harness.once("error", reject);
    void exit.then(({ code, signal }) =>
      reject(
        new Error(
          `harness ended before READY (code ${code}, signal ${signal}): ${stderr.slice(0, 2_000)}`
        )
      )
    );
  });

  return { harness, exit, ...pids };
}

function cleanUp(started: Started | undefined): void {
  if (!started) return;
  if (isAlive(started.tool)) killIfAlive(started.tool);
  if (isAlive(started.cli)) killIfAlive(started.cli);
  if (started.harness.exitCode === null && started.harness.signalCode === null) {
    started.harness.kill("SIGKILL");
  }
}

describe("worker stop signals on a real process", () => {
  it.each(["SIGINT", "SIGTERM", "SIGHUP"] as const)(
    "%s closes the workers, exits 0 and kills the CLI group",
    async (signal) => {
      let started: Started | undefined;
      try {
        started = await startHarness("worker");
        const { cli, tool } = started;
        expect(isAlive(cli)).toBe(true);
        expect(isAlive(tool)).toBe(true);

        started.harness.kill(signal);

        expect(await started.exit).toEqual({ code: 0, signal: null });
        expect(await waitUntil(() => !isAlive(cli) && !isAlive(tool), 2_000)).toBe(true);
      } finally {
        cleanUp(started);
      }
    },
    30_000
  );
});

describe("server stop signals on a real process", () => {
  it.each(["SIGINT", "SIGTERM", "SIGHUP"] as const)(
    "%s kills the CLI group and still ends the process by that signal",
    async (signal) => {
      let started: Started | undefined;
      try {
        started = await startHarness("server");
        const { cli, tool } = started;
        expect(isAlive(cli)).toBe(true);
        expect(isAlive(tool)).toBe(true);

        started.harness.kill(signal);

        expect(await started.exit).toEqual({ code: null, signal });
        expect(await waitUntil(() => !isAlive(cli) && !isAlive(tool), 2_000)).toBe(true);
      } finally {
        cleanUp(started);
      }
    },
    30_000
  );
});
