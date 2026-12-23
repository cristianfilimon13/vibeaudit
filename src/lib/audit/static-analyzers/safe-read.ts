import { readFile, stat } from "fs/promises";
import { assertPathInRepo } from "@/lib/audit/tools/path-guard";
import { listFiles } from "@/lib/audit/tools/file-search";
import { SAFE_READ_MAX_BYTES } from "./types";

export type SafeReadErrorCode =
  | "missing"
  | "outside_repo"
  | "unsupported_path"
  | "too_large"
  | "binary"
  | "invalid_json"
  | "read_error";

export type SafeReadResult =
  | {
      ok: true;
      path: string;
      resolvedPath: string;
      content: string;
      truncated: boolean;
    }
  | {
      ok: false;
      path: string;
      code: SafeReadErrorCode;
      message: string;
    };

export async function safeReadText(
  repoPath: string,
  requestedPath: string,
  options?: { maxBytes?: number }
): Promise<SafeReadResult> {
  const maxBytes = options?.maxBytes ?? SAFE_READ_MAX_BYTES;
  let resolvedPath: string;
  try {
    resolvedPath = await assertPathInRepo(repoPath, requestedPath);
  } catch (error) {
    return {
      ok: false,
      path: requestedPath,
      code: classifyPathError(error),
      message: error instanceof Error ? error.message : String(error),
    };
  }

  try {
    const details = await stat(resolvedPath);
    if (details.size > maxBytes) {
      return {
        ok: false,
        path: requestedPath,
        code: "too_large",
        message: `File '${requestedPath}' exceeds ${maxBytes} bytes`,
      };
    }

    const bytes = await readFile(resolvedPath);
    if (bytes.includes(0)) {
      return {
        ok: false,
        path: requestedPath,
        code: "binary",
        message: `File '${requestedPath}' appears to be binary`,
      };
    }

    return {
      ok: true,
      path: requestedPath,
      resolvedPath,
      content: bytes.toString("utf8"),
      truncated: false,
    };
  } catch (error) {
    return {
      ok: false,
      path: requestedPath,
      code: "read_error",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function safeReadJson<T = unknown>(
  repoPath: string,
  requestedPath: string,
  options?: { maxBytes?: number }
): Promise<
  | { ok: true; path: string; value: T }
  | { ok: false; path: string; code: SafeReadErrorCode; message: string }
> {
  const text = await safeReadText(repoPath, requestedPath, options);
  if (!text.ok) return text;

  try {
    return {
      ok: true,
      path: requestedPath,
      value: JSON.parse(text.content) as T,
    };
  } catch (error) {
    return {
      ok: false,
      path: requestedPath,
      code: "invalid_json",
      message: `Invalid JSON in '${requestedPath}': ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
}

export async function safeListFiles(repoPath: string): Promise<string[]> {
  const root = await assertPathInRepo(repoPath, ".");
  return listFiles(root);
}

function classifyPathError(error: unknown): SafeReadErrorCode {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("does not exist")) return "missing";
  if (message.includes("outside repository")) return "outside_repo";
  if (message.includes("unsupported separators")) return "unsupported_path";
  return "read_error";
}
