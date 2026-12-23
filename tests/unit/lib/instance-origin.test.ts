// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { sessionCookieNames } from "@/lib/auth/cookie-names";
import { getInstanceUrl } from "@/lib/github/app-manifest";
import {
  DEFAULT_APP_URL,
  instanceOrigin,
  runtimeInstanceOrigin,
} from "@/lib/instance-origin";

// The proxy compares a request's Origin with instanceOrigin(AUTH_URL ||
// NEXT_PUBLIC_APP_URL). The cookie names and the GitHub App URLs read the same
// two variables. The three must agree on every setting, or a browser on the
// configured address gets 403 while its session cookie still works.

interface Setting {
  name: string;
  AUTH_URL?: string;
  NEXT_PUBLIC_APP_URL?: string;
  origin: string;
}

const SETTINGS: Setting[] = [
  {
    name: "only AUTH_URL",
    AUTH_URL: "https://audit.example.com",
    origin: "https://audit.example.com",
  },
  {
    name: "only NEXT_PUBLIC_APP_URL",
    NEXT_PUBLIC_APP_URL: "http://192.168.1.20:3135",
    origin: "http://192.168.1.20:3135",
  },
  { name: "neither", origin: "http://localhost:3135" },
  {
    name: "https with a trailing slash",
    AUTH_URL: "https://audit.example.com/",
    NEXT_PUBLIC_APP_URL: "http://localhost:3135",
    origin: "https://audit.example.com",
  },
  {
    name: "a host in capitals",
    AUTH_URL: "https://Audit.Example.COM",
    origin: "https://audit.example.com",
  },
  {
    name: "the default port written out",
    AUTH_URL: "https://audit.example.com:443",
    origin: "https://audit.example.com",
  },
];

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("instanceOrigin", () => {
  it.each(SETTINGS)("agrees with the GitHub App URL and the cookie names: $name", (setting) => {
    vi.stubEnv("AUTH_URL", setting.AUTH_URL);
    vi.stubEnv("NEXT_PUBLIC_APP_URL", setting.NEXT_PUBLIC_APP_URL);
    const appUrl = process.env.AUTH_URL || process.env.NEXT_PUBLIC_APP_URL;

    const origin = runtimeInstanceOrigin();

    expect(origin).toBe(setting.origin);
    expect(origin).toBe(new URL(getInstanceUrl()).origin);
    expect(sessionCookieNames(appUrl).sessionToken.startsWith("__Host-")).toBe(
      origin!.startsWith("https:")
    );
  });

  it("falls back to the env default when both variables are unset", () => {
    expect(DEFAULT_APP_URL).toBe("http://localhost:3135");
    expect(instanceOrigin(undefined)).toBe("http://localhost:3135");
  });

  it("counts an empty value as unset", () => {
    expect(instanceOrigin("")).toBe("http://localhost:3135");
  });

  it("returns null for a value that is not a URL", () => {
    expect(instanceOrigin("audit.example.com")).toBeNull();
    expect(instanceOrigin("not a url")).toBeNull();
  });

  it("returns null for a host and port without a scheme", () => {
    // `new URL("localhost:3135")` parses `localhost:` as the scheme, and the
    // origin of such a URL is the string "null".
    expect(instanceOrigin("localhost:3135")).toBeNull();
  });
});

// Next.js replaces a literal NEXT_PUBLIC_* env read with its value at build
// time (node_modules/next/dist/docs/app/guides/environment-variables.md). The
// Docker builder builds with NEXT_PUBLIC_APP_URL=http://127.0.0.1:3135. This
// builds the module the same way, then runs it with the env of the running
// instance.
const LITERAL_PUBLIC_URL_READ = "process.env.NEXT_PUBLIC_APP_URL";

function buildWithPublicAppUrl(buildValue: string) {
  const source = readFileSync(
    resolve(__dirname, "../../../src/lib/instance-origin.ts"),
    "utf8"
  ).replaceAll(LITERAL_PUBLIC_URL_READ, JSON.stringify(buildValue));
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  });
  return (runtimeEnv: Record<string, string | undefined>) => {
    const commonJsModule = {
      exports: {} as { runtimeInstanceOrigin: () => string | null },
    };
    vm.runInNewContext(outputText, {
      module: commonJsModule,
      exports: commonJsModule.exports,
      process: { env: runtimeEnv },
      URL,
    });
    return commonJsModule.exports;
  };
}

describe("runtimeInstanceOrigin in a production build", () => {
  it("follows the NEXT_PUBLIC_APP_URL the instance runs with, not the build value", () => {
    const built = buildWithPublicAppUrl("http://127.0.0.1:3135");

    const running = built({ NEXT_PUBLIC_APP_URL: "https://audit.example.com" });

    expect(running.runtimeInstanceOrigin()).toBe("https://audit.example.com");
  });

  it("still prefers AUTH_URL", () => {
    const built = buildWithPublicAppUrl("http://127.0.0.1:3135");

    const running = built({
      AUTH_URL: "https://audit.example.com",
      NEXT_PUBLIC_APP_URL: "http://localhost:3135",
    });

    expect(running.runtimeInstanceOrigin()).toBe("https://audit.example.com");
  });
});
