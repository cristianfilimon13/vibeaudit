import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** True while the pid (or any member of the group for a negative pid) can still run. */
export function isAlive(
  pid: number,
  procDir = process.platform === "linux" ? "/proc" : undefined
): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    // A group probe can briefly return EPERM during teardown on macOS.
    // As in groupExists, keep waiting until the kernel confirms it is gone.
    if (pid < 0 && code === "EPERM") return true;
    throw error;
  }
  // Linux containers may have no reaper. A zombie still answers signal 0,
  // but cannot write to the store or hold a pipe open.
  if (!procDir) return true;
  const candidates = pid > 0
    ? [String(pid)]
    : readdirSync(procDir).filter((name) => /^\d+$/.test(name));
  return candidates.some((name) => {
    try {
      const stat = readFileSync(join(procDir, name, "stat"), "utf8");
      // The parenthesized command can itself contain spaces and parentheses.
      const [state, , group] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      return state !== "Z" && (pid > 0 || Number(group) === -pid);
    } catch (error) {
      // The process can exit between kill/readdir and reading its state.
      if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
      throw error;
    }
  });
}

/** Polls `check` until it is true or `timeoutMs` has passed; returns the last result. */
export async function waitUntil(
  check: () => boolean,
  timeoutMs: number,
  stepMs = 50
): Promise<boolean> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start >= timeoutMs) return false;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  return true;
}

/**
 * Waits for a file that a fake CLI writes with `echo $$ > file` and returns
 * the pid in it. The regex waits out a half-written file.
 */
export async function readPidFile(path: string, timeoutMs = 5_000): Promise<number> {
  let pid: number | undefined;
  const found = await waitUntil(() => {
    if (!existsSync(path)) return false;
    const match = /^(\d+)\n$/.exec(readFileSync(path, "utf8"));
    if (match) pid = Number(match[1]);
    return pid !== undefined;
  }, timeoutMs);
  if (!found || pid === undefined) throw new Error(`no pid in ${path} after ${timeoutMs} ms`);
  return pid;
}

/** Cleanup for a failed assertion: a test must not leave a 30 s sleep behind. */
export function killIfAlive(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}
