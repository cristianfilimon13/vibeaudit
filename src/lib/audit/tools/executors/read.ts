import { open } from "fs/promises";
import { assertPathInRepo } from "../path-guard";
import { capToolOutput } from "../types";
import type { ToolExecutionContext } from "../types";

/** The largest file Read loads. The offset and the limit apply only after the load. */
export const READ_MAX_BYTES = 1024 * 1024;

interface ReadInput {
  path?: unknown;
  offset?: unknown;
  limit?: unknown;
}

export async function executeRead(
  input: unknown,
  context: ToolExecutionContext
): Promise<string> {
  const parsed = input as ReadInput;
  if (typeof parsed.path !== "string" || !parsed.path.trim()) {
    throw new Error("Read requires a non-empty path");
  }

  const offset = clampInteger(parsed.offset, 0, 0, 1_000_000);
  const limit = clampInteger(parsed.limit, 2000, 1, 5000);
  const resolved = await assertPathInRepo(context.repoPath, parsed.path);
  const bytes = await readBounded(resolved);
  if (bytes.includes(0)) {
    throw new Error(`Read refused binary file '${parsed.path}'`);
  }
  const text = bytes.toString("utf8");
  const lines = text.split(/\r?\n/);
  const selected = lines.slice(offset, offset + limit);
  const numbered = selected
    .map((line, index) => `${offset + index + 1}: ${line}`)
    .join("\n");

  return capToolOutput(numbered || "[No content]");
}

async function readBounded(path: string): Promise<Buffer> {
  const file = await open(path, "r");
  try {
    const { size } = await file.stat();
    if (size > READ_MAX_BYTES) {
      throw new Error(`File is too large to read (${size} bytes, limit ${READ_MAX_BYTES})`);
    }
    // The file can grow after stat. A single extra byte distinguishes a
    // file at the limit from a file which would be silently truncated.
    const buffer = Buffer.allocUnsafe(READ_MAX_BYTES + 1);
    let used = 0;
    while (used < buffer.length) {
      const { bytesRead } = await file.read(buffer, used, buffer.length - used, used);
      if (!bytesRead) return buffer.subarray(0, used);
      used += bytesRead;
    }
    throw new Error(`File is too large to read (limit ${READ_MAX_BYTES} bytes)`);
  } finally {
    await file.close();
  }
}

function clampInteger(
  value: unknown,
  fallback: number,
  min: number,
  max: number
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}
