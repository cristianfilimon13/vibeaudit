import { killCliGroupsOnSignals, spawnCliProcess } from "@/lib/audit/cli-process";
import { installWorkerShutdown } from "@/lib/queue/worker-shutdown";

/**
 * Child process for tests/integration/audit/cli-stop-signals.test.ts, run with
 * `node --import tsx`. Mode `worker` installs the worker's stop handlers
 * (scripts/worker.ts), mode `server` the Next.js server's signal hook
 * (src/instrumentation.ts). Then it spawns a CLI that ignores SIGTERM, with a
 * forked tool that ignores it too, prints `READY {"cli":…,"tool":…}` and waits
 * for the test's signal.
 */

const mode = process.argv[2];
if (mode === "worker") {
  installWorkerShutdown([{ close: async () => {} }]);
} else if (mode === "server") {
  killCliGroupsOnSignals();
} else {
  throw new Error(`unknown mode: ${mode}`);
}

const handle = spawnCliProcess(
  "sh",
  ["-c", "trap '' TERM; (trap '' TERM; echo ready; exec sleep 30) & echo \"tool $!\"; wait"],
  {
    cwd: process.cwd(),
    env: { PATH: process.env.PATH } as unknown as NodeJS.ProcessEnv,
  }
);

let output = "";
let announced = false;
handle.child.stdout.on("data", (chunk: Buffer) => {
  output += chunk.toString("utf8");
  const match = /tool (\d+)/.exec(output);
  if (announced || !match || !output.includes("ready")) return;
  announced = true;
  process.stdout.write(
    `READY ${JSON.stringify({ cli: handle.child.pid, tool: Number(match[1]) })}\n`
  );
});
