import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

function readText(path: string): string {
  return readFileSync(path, "utf8");
}

describe("test infrastructure guards", () => {
  it("exposes the expected local test infrastructure npm scripts", () => {
    const packageJson = JSON.parse(readText("package.json")) as {
      scripts: Record<string, string>;
    };

    expect(packageJson.scripts["test:db"]).toBe(
      "bash scripts/setup-test-db.sh && vitest run --config vitest.db.config.ts",
    );
    expect(packageJson.scripts["test:migrate-check"]).toBe("bash scripts/migrate-check.sh");
    expect(packageJson.scripts["test:coverage"]).toBe("vitest run --coverage");
  });

  it("runs the DB-backed test tier before migration drift check in pre-push", () => {
    const hook = readText(".husky/pre-push");
    const dbTestIndex = hook.indexOf("npm run test:db");
    const migrateCheckIndex = hook.indexOf("npm run test:migrate-check");

    expect(dbTestIndex).toBeGreaterThanOrEqual(0);
    expect(migrateCheckIndex).toBeGreaterThan(dbTestIndex);
  });

  it("validates migrations from a fresh disposable database", () => {
    const script = readText("scripts/migrate-check.sh");

    expect(script).toContain("MIGRATE_CHECK_DB_NAME");
    expect(script).toContain("MIGRATE_CHECK_DATABASE_URL");
    expect(script).toContain("CREATE DATABASE");
    expect(script).toContain("DROP DATABASE IF EXISTS");
    expect(script).not.toContain('DATABASE_URL="${TEST_DATABASE_URL}" npx prisma migrate deploy');
    expect(script).not.toContain("MIGRATE_CHECK_DATABASE_URL:-");
    expect(script).toContain(
      'MIGRATE_CHECK_DATABASE_URL="postgresql://${DB_USER}:${POSTGRES_PASSWORD}@${DB_HOST}:${DB_PORT}/${MIGRATE_CHECK_DB_NAME}"',
    );
  });

  it("quotes database names in the DB bootstrap and migration-check scripts", () => {
    const setupScript = readText("scripts/setup-test-db.sh");
    const migrateScript = readText("scripts/migrate-check.sh");

    expect(setupScript).toContain("quote_database_name");
    expect(setupScript).toContain('CREATE DATABASE $(quote_database_name "${TEST_DB_NAME}")');
    expect(migrateScript).toContain("quote_database_name");
    expect(migrateScript).toContain(
      'CREATE DATABASE $(quote_database_name "${MIGRATE_CHECK_DB_NAME}")',
    );
  });

  it("keeps coverage gates and lcov artifact reporting enabled", () => {
    const config = readText("vitest.config.ts");

    expect(config).toContain('reporter: ["text", "json", "html", "lcov"]');
    expect(config).toContain("lines: 60");
    expect(config).toContain("functions: 60");
    expect(config).toContain("branches: 50");
    expect(config).toContain('"src/lib/audit/**"');
    expect(config).toContain('"src/lib/findings/**"');
  });

  it("keeps the real-DB Vitest project isolated from the default tier", () => {
    const dbConfig = readText("vitest.db.config.ts");

    expect(dbConfig).toContain('environment: "node"');
    expect(dbConfig).toContain('include: ["tests/db/**/*.test.ts"]');
    expect(dbConfig).toContain('setupFiles: ["tests/db/setup.ts"]');
    expect(dbConfig).toContain('process.env.DATABASE_URL = testDatabaseUrl');
    expect(dbConfig).toContain("fileParallelism: false");
  });

  it("documents and ignores generated test artifacts", () => {
    const gitignore = readText(".gitignore");
    const readme = readText("tests/README.md");

    expect(gitignore).toContain("/coverage");
    expect(gitignore).toContain("/playwright-report");
    expect(gitignore).toContain("tests/e2e/fixtures/storageState.json");
    expect(readme).toContain("tests/{unit,integration,db,components,e2e}");
    expect(readme).toContain("fresh disposable `vibeaudit_test_migrate_check_*` database");
  });

  it("preserves Playwright baseURL for the cookieless page fixture", () => {
    const fixture = readText("tests/e2e/fixtures/index.ts");

    expect(fixture).toMatch(/cookielessPage:\s*async\s*\(\{\s*browser,\s*baseURL\s*\}/);
    expect(fixture).toMatch(/browser\.newContext\(\{\s*baseURL\s*\}\)/);
  });

  it("scopes Playwright auth and no-auth projects away from opposite-only specs", () => {
    const config = readText("playwright.config.ts");

    expect(config).toContain("publicOnlySpecs");
    expect(config).toContain("authenticatedOnlySpecs");
    expect(config).toMatch(/name:\s*"storageState"[\s\S]*testIgnore:\s*publicOnlySpecs/);
    expect(config).toMatch(/name:\s*"no-auth"[\s\S]*testIgnore:\s*authenticatedOnlySpecs/);
  });
});
