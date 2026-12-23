// @vitest-environment node
import os from "node:os";
import { describe, expect, it } from "vitest";

import { CLI_KILL_GRACE_MS } from "@/lib/audit/cancellation";
import { spawnCliProcess } from "@/lib/audit/cli-process";

/**
 * A real process, no network: a shell that ignores SIGTERM stands in for a
 * wedged CLI. Only the SIGKILL on the group after the grace period ends it.
 */
describe("spawnCliProcess with a real child that ignores SIGTERM", () => {
  it(
    "ends it with SIGKILL on the group within the grace period plus 2 s",
    async () => {
      // `echo ready` comes after the trap: a SIGTERM sent before the trap is
      // set would end the shell at once and test nothing.
      const handle = spawnCliProcess("sh", ["-c", "trap '' TERM; echo ready; sleep 30"], {
        cwd: os.tmpdir(),
        env: { PATH: process.env.PATH } as unknown as NodeJS.ProcessEnv,
      });
      const pid = handle.child.pid;
      expect(pid).toBeDefined();

      let exited = false;
      void handle.exited.then(() => {
        exited = true;
      });

      try {
        await new Promise<void>((resolve, reject) => {
          handle.child.stdout.on("data", (chunk: Buffer) => {
            if (chunk.toString("utf8").includes("ready")) resolve();
          });
          handle.child.once("error", reject);
        });

        const start = Date.now();
        handle.terminate();
        const result = await handle.exited;
        const elapsed = Date.now() - start;

        expect(result).toEqual({ code: null, signal: "SIGKILL" });
        // SIGTERM did nothing: the SIGKILL came after the grace period.
        expect(elapsed).toBeGreaterThanOrEqual(CLI_KILL_GRACE_MS - 10);
        expect(elapsed).toBeLessThanOrEqual(CLI_KILL_GRACE_MS + 2_000);
      } finally {
        // A failed assertion must not leave the shell running for 30 s.
        if (!exited && pid !== undefined) {
          try {
            process.kill(-pid, "SIGKILL");
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
          }
        }
      }
    },
    CLI_KILL_GRACE_MS + 10_000
  );
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

/**
 * The CLI obeys SIGTERM, but a tool it forked ignores it. The CLI exits within
 * the grace period, and the SIGKILL to the group must still come.
 */
describe("spawnCliProcess with a CLI that exits on SIGTERM and a forked tool that ignores it", () => {
  it(
    "kills the forked tool with SIGKILL on the group at the end of the grace period",
    async () => {
      // The tool prints `ready` after its trap, and the shell prints its pid.
      const handle = spawnCliProcess(
        "sh",
        ["-c", "(trap '' TERM; echo ready; exec sleep 30) & echo \"tool $!\"; wait"],
        {
          cwd: os.tmpdir(),
          env: { PATH: process.env.PATH } as unknown as NodeJS.ProcessEnv,
        }
      );
      let toolPid: number | undefined;

      try {
        await new Promise<void>((resolve, reject) => {
          let output = "";
          handle.child.stdout.on("data", (chunk: Buffer) => {
            output += chunk.toString("utf8");
            const match = /tool (\d+)/.exec(output);
            if (match) toolPid = Number(match[1]);
            if (toolPid !== undefined && output.includes("ready")) resolve();
          });
          handle.child.once("error", reject);
        });
        const tool = toolPid as number;

        const start = Date.now();
        handle.terminate();
        const result = await handle.exited;

        // The CLI obeyed SIGTERM; its tool ignored it.
        expect(result).toEqual({ code: null, signal: "SIGTERM" });
        expect(Date.now() - start).toBeLessThan(CLI_KILL_GRACE_MS);
        expect(isAlive(tool)).toBe(true);

        while (isAlive(tool) && Date.now() - start < CLI_KILL_GRACE_MS + 2_000) {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        expect(isAlive(tool)).toBe(false);
        expect(Date.now() - start).toBeGreaterThanOrEqual(CLI_KILL_GRACE_MS - 10);
      } finally {
        // A failed assertion must not leave the tool running for 30 s.
        if (toolPid !== undefined && isAlive(toolPid)) process.kill(toolPid, "SIGKILL");
      }
    },
    CLI_KILL_GRACE_MS + 10_000
  );
});
