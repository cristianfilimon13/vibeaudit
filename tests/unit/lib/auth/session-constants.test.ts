import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import { SESSION_REVALIDATE_MS } from "@/lib/auth/session-constants";

// The revalidation window bounds how long a removed right or a changed
// credential keeps working in an issued session cookie.
describe("session constants", () => {
  it("re-reads the user row at least every 5 minutes", () => {
    expect(SESSION_REVALIDATE_MS).toBeGreaterThan(0);
    expect(SESSION_REVALIDATE_MS).toBeLessThanOrEqual(5 * 60_000);
  });

  // A constants module any runtime can load, edge included: it pulls in no
  // other module. The module runs here with a `require` that refuses every
  // name, so any import it keeps at runtime fails the test.
  it("loads without any other module", () => {
    const source = readFileSync(
      join(process.cwd(), "src", "lib", "auth", "session-constants.ts"),
      "utf8"
    );
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    });
    const loaded = { exports: {} as Record<string, unknown> };
    const require = (name: string) => {
      throw new Error(`session-constants imports ${name}`);
    };

    runInNewContext(outputText, { module: loaded, exports: loaded.exports, require });

    expect(loaded.exports.SESSION_REVALIDATE_MS).toBe(SESSION_REVALIDATE_MS);
  });
});
