import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Dependency & supply-chain hygiene regression guard. The guarded thing IS the
 * shape of `package.json` + `.npmrc`, so this test locks that
 * shape in: a careless edit or a lockfile regeneration that silently re-classifies
 * or un-pins a package will fail here instead of shipping.
 */
const ROOT = process.cwd();

interface PackageJson {
  engines?: Record<string, string>;
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
}

const pkg = JSON.parse(
  readFileSync(join(ROOT, "package.json"), "utf8"),
) as PackageJson;

describe("dependency classification", () => {
  it("ships tsx and dotenv as runtime dependencies", () => {
    // The worker boots via `tsx scripts/worker.ts` and loads env through dotenv,
    // so `npm ci --omit=dev` must keep both.
    expect(pkg.dependencies).toHaveProperty("tsx");
    expect(pkg.dependencies).toHaveProperty("dotenv");
    expect(pkg.devDependencies).not.toHaveProperty("tsx");
    expect(pkg.devDependencies).not.toHaveProperty("dotenv");
  });

  it("keeps @types/react-syntax-highlighter as a devDependency only", () => {
    expect(pkg.devDependencies).toHaveProperty("@types/react-syntax-highlighter");
    expect(pkg.dependencies).not.toHaveProperty("@types/react-syntax-highlighter");
  });

  it("does not declare @types/bcryptjs (bcryptjs ships its own types)", () => {
    expect(pkg.dependencies).not.toHaveProperty("@types/bcryptjs");
    expect(pkg.devDependencies).not.toHaveProperty("@types/bcryptjs");
  });
});

describe("retired packages", () => {
  it.each(["jszip", "@tabler/icons-react", "@getbrevo/brevo"])(
    "no longer declares %s in any dependency group",
    (name) => {
      expect(pkg.dependencies).not.toHaveProperty(name);
      expect(pkg.devDependencies).not.toHaveProperty(name);
    },
  );

  it("declares fflate as the jszip replacement (runtime)", () => {
    expect(pkg.dependencies).toHaveProperty("fflate");
  });
});

describe("determinism & enforcement", () => {
  it.each(["next-auth", "bcryptjs", "@octokit/auth-app", "simple-git"])(
    "exact-pins the credential-set package %s (no caret/tilde/range)",
    (name) => {
      const spec = pkg.dependencies[name];
      expect(spec).toBeDefined();
      // An exact pin starts with a digit; a range starts with ^ ~ >= < etc.
      expect(spec).toMatch(/^\d/);
    },
  );

  it("bumps @types/node to the ^24 line (matches the Docker node:24 runtime)", () => {
    expect(pkg.devDependencies["@types/node"]).toMatch(/^\^?24/);
  });

  it("declares an engines.node floor of >=22", () => {
    expect(pkg.engines?.node).toBeDefined();
    expect(pkg.engines?.node).toContain("22");
  });

  it("enforces the engines floor via .npmrc engine-strict", () => {
    const npmrc = readFileSync(join(ROOT, ".npmrc"), "utf8");
    expect(npmrc).toMatch(/^\s*engine-strict\s*=\s*true\s*$/m);
  });
});
