import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

import { UPSTREAM_SOURCE_URL } from "@/lib/source-url";

/**
 * The open source project files. They are contracts:
 * scripts/init-env.sh builds .env.production from .env.example, and the
 * release check follows the README quick start word for word.
 */
const ROOT = process.cwd();
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");

// One repo URL for package.json, the README clone command and the default
// target of the Source link.
const REPOSITORY_URL = `${UPSTREAM_SOURCE_URL}.git`;
// `git clone` names the folder after the repo.
const REPOSITORY_NAME = UPSTREAM_SOURCE_URL.split("/").pop();
const REPOSITORY_OWNER_URL = UPSTREAM_SOURCE_URL.slice(0, UPSTREAM_SOURCE_URL.lastIndexOf("/") + 1);

// Keys the compose files read for `${…}` that are not in envSchema.
// FS_PROJECT_ROOT is in both.
const COMPOSE_KEYS = [
  "POSTGRES_PASSWORD",
  "VIBEAUDIT_BIND",
  "VIBEAUDIT_PORT",
  "VIBEAUDIT_DB_VOLUME",
  "VIBEAUDIT_REDIS_VOLUME",
  "FS_PROJECT_ROOT",
];

const QUICK_START_COMMANDS = [
  `git clone ${REPOSITORY_URL} && cd ${REPOSITORY_NAME}`,
  "./scripts/init-env.sh",
  "docker compose -f docker-compose.prod.yml up -d --build",
  "docker compose -f docker-compose.prod.yml exec worker claude auth login",
  "open http://localhost:3135",
];

function find<T extends ts.Node>(
  root: ts.Node,
  match: (node: ts.Node) => node is T
): T | undefined {
  if (match(root)) return root;
  return ts.forEachChild(root, (child) => find(child, match));
}

// The property names of the object passed to z.object() in
// `const envSchema = …` (src/lib/env.ts does not export the schema). The
// argument is an object literal, or the name of a `const` that holds one.
function envSchemaKeys(): string[] {
  const file = ts.createSourceFile(
    "env.ts",
    read("src/lib/env.ts"),
    ts.ScriptTarget.Latest,
    true
  );
  const declaration = find(
    file,
    (node): node is ts.VariableDeclaration =>
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === "envSchema"
  );
  if (!declaration?.initializer) {
    throw new Error("const envSchema not found in src/lib/env.ts");
  }
  const objectCall = find(
    declaration.initializer,
    (node): node is ts.CallExpression =>
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "object"
  );
  const argument = objectCall?.arguments[0];
  const shape =
    argument && ts.isIdentifier(argument)
      ? find(
          file,
          (node): node is ts.VariableDeclaration =>
            ts.isVariableDeclaration(node) &&
            ts.isIdentifier(node.name) &&
            node.name.text === argument.text
        )?.initializer
      : argument;
  if (!shape || !ts.isObjectLiteralExpression(shape)) {
    throw new Error("z.object({ … }) not found in envSchema");
  }
  return shape.properties.map((property) => {
    if (!ts.isPropertyAssignment(property) || !ts.isIdentifier(property.name)) {
      throw new Error(`Unexpected envSchema member: ${property.getText(file)}`);
    }
    return property.name.text;
  });
}

interface EnvExampleKey {
  key: string;
  line: number;
  marker: "REQUIRED" | "OPTIONAL" | undefined;
}

// A key line is `KEY=…` or a commented `# KEY=…`.
const KEY_LINE = /^(?:#\s*)?([A-Z][A-Z0-9_]*)=/;
const MARKER = /^# (REQUIRED|OPTIONAL)\b/;

// Every key line of .env.example, with the marker of the comment block right
// above it (up to a blank line or the previous key line).
function envExampleKeys(): EnvExampleKey[] {
  const lines = read(".env.example").split("\n");
  const keys: EnvExampleKey[] = [];
  lines.forEach((line, index) => {
    const keyMatch = KEY_LINE.exec(line);
    if (!keyMatch) return;
    let marker: EnvExampleKey["marker"];
    for (let above = index - 1; above >= 0; above--) {
      const comment = lines[above];
      if (!comment.startsWith("#") || KEY_LINE.test(comment)) break;
      const markerMatch = MARKER.exec(comment);
      if (markerMatch) {
        marker = markerMatch[1] as EnvExampleKey["marker"];
        break;
      }
    }
    keys.push({ key: keyMatch[1], line: index + 1, marker });
  });
  return keys;
}

// The body of a `## <title>` section, up to the next `## ` heading.
function readmeSection(title: string): string {
  const readme = read("README.md");
  const heading = `\n## ${title}\n`;
  const start = readme.indexOf(heading);
  if (start === -1) throw new Error(`README.md has no "## ${title}" section`);
  const body = readme.slice(start + heading.length);
  const end = body.search(/^## /m);
  return end === -1 ? body : body.slice(0, end);
}

describe("LICENSE", () => {
  it("is the AGPL-3.0 text", () => {
    const license = read("LICENSE");
    expect(license.trimStart().startsWith("GNU AFFERO GENERAL PUBLIC LICENSE")).toBe(true);
    expect(license).toContain("Version 3, 19 November 2007");
  });

  it("is byte-for-byte the FSF text of AGPL-3.0 (gnu.org/licenses/agpl-3.0.txt)", () => {
    const sha256 = createHash("sha256").update(readFileSync(join(ROOT, "LICENSE"))).digest("hex");
    expect(sha256).toBe("8486a10c4393cee1c25392769ddd3b2d6c242d6ec7928e1414efff7dfb2f07ef");
  });

  it("LICENSE, README.md and CONTRIBUTING.md never say proprietary or private product", () => {
    for (const path of ["LICENSE", "README.md", "CONTRIBUTING.md"]) {
      expect(read(path), path).not.toMatch(/proprietary|private product/i);
    }
  });
});

describe("package.json", () => {
  const pkg = JSON.parse(read("package.json")) as Record<string, unknown>;

  it("names the open source package", () => {
    expect(pkg.name).toBe("vibeaudit");
    expect(pkg.version).toBe("1.0.1");
    expect(pkg.license).toBe("AGPL-3.0-only");
    // Distribution is git + Docker; private blocks an accidental npm publish.
    expect(pkg.private).toBe(true);
    expect(pkg.repository).toEqual({ type: "git", url: REPOSITORY_URL });
  });

  it("shows the package version in the README and the latest changelog entry", () => {
    expect(read("README.md")).toContain(`Early release (${pkg.version})`);
    const latest = read("CHANGELOG.md").match(/^## (\d+\.\d+\.\d+)\b/m);
    expect(latest?.[1]).toBe(pkg.version);
  });

  it("matches the root entry of package-lock.json", () => {
    const lock = JSON.parse(read("package-lock.json")) as {
      name: string;
      version: string;
      packages: Record<string, { name?: string; version?: string; license?: string }>;
    };
    expect(lock.name).toBe(pkg.name);
    expect(lock.version).toBe(pkg.version);
    expect(lock.packages[""]).toMatchObject({
      name: pkg.name,
      version: pkg.version,
      license: pkg.license,
    });
  });
});

describe(".env.example", () => {
  const schemaKeys = envSchemaKeys();
  const exampleKeys = envExampleKeys();

  it("reads the envSchema keys from src/lib/env.ts", () => {
    expect(schemaKeys).toContain("DATABASE_URL");
    expect(schemaKeys).toContain("SOURCE_CODE_URL");
    expect(schemaKeys.length).toBeGreaterThan(50);
  });

  it("lists every envSchema key", () => {
    const listed = new Set(exampleKeys.map(({ key }) => key));
    expect(schemaKeys.filter((key) => !listed.has(key))).toEqual([]);
  });

  it("lists no key outside envSchema except the compose keys", () => {
    const allowed = new Set([...schemaKeys, ...COMPOSE_KEYS]);
    expect(exampleKeys.filter(({ key }) => !allowed.has(key))).toEqual([]);
  });

  it("marks every key REQUIRED or OPTIONAL", () => {
    expect(exampleKeys.filter(({ marker }) => marker === undefined)).toEqual([]);
  });

  it("lists each key once (init-env.sh replaces only the first line of a key)", () => {
    const counts = new Map<string, number>();
    for (const { key } of exampleKeys) counts.set(key, (counts.get(key) ?? 0) + 1);
    expect([...counts].filter(([, count]) => count > 1)).toEqual([]);
  });
});

describe("README.md quick start", () => {
  it("is exactly five commands in one code block", () => {
    const section = readmeSection("Quick start");
    const blocks = [...section.matchAll(/^```[a-z]*\n([\s\S]*?)^```$/gm)];
    expect(blocks).toHaveLength(1);
    const commands = blocks[0][1]
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#"))
      .map((line) => line.replace(/\s+#.*$/, ""));
    expect(commands).toEqual(QUICK_START_COMMANDS);
  });
});

describe("README.md links", () => {
  const readme = read("README.md");
  // Markdown links and images, without the ones inside code blocks.
  const prose = readme.replace(/^```[\s\S]*?^```$/gm, "");
  const targets = [...prose.matchAll(/!?\[[^\]]*\]\(([^)\s]+)\)/g)].map((m) => m[1]);
  // GitHub's anchor for a heading: lower case, punctuation dropped, spaces to dashes.
  const anchors = new Set(
    [...readme.matchAll(/^#{1,6} (.+)$/gm)].map((m) =>
      m[1].toLowerCase().replace(/[^a-z0-9 -]/g, "").replace(/ /g, "-")
    )
  );

  it("every relative link and image resolves to a file in the repo", () => {
    const relative = targets.filter((t) => !/^[a-z]+:/.test(t) && !t.startsWith("#"));
    expect(relative.length).toBeGreaterThan(0);
    for (const target of relative) {
      const path = target.split("#")[0];
      expect(existsSync(join(ROOT, path)), target).toBe(true);
    }
  });

  it("has 2 to 4 screenshots, all under docs/assets", () => {
    const images = [...prose.matchAll(/!\[[^\]]+\]\(([^)\s]+)\)/g)].map((m) => m[1]);
    expect(images.length).toBeGreaterThanOrEqual(2);
    expect(images.length).toBeLessThanOrEqual(4);
    for (const image of images) expect(image).toMatch(/^\.\/docs\/assets\/[a-z-]+\.png$/);
  });

  it("every in-page link points at a heading", () => {
    for (const target of targets.filter((t) => t.startsWith("#"))) {
      expect(anchors.has(target.slice(1)), target).toBe(true);
    }
  });

  it("sends issues to the upstream repo", () => {
    expect(readme).toContain(`(${UPSTREAM_SOURCE_URL}/issues)`);
  });
});

describe("repo links", () => {
  it.each(["README.md", "SECURITY.md", "CONTRIBUTING.md", "package.json"])(
    "%s links only to the upstream repo of this owner",
    (path) => {
      const links = [...read(path).matchAll(/https:\/\/github\.com\/[\w-]+\/[\w.-]+/g)]
        .map((m) => m[0].replace(/\.git$/, ""))
        .filter((url) => url.startsWith(REPOSITORY_OWNER_URL));
      expect(links.length, path).toBeGreaterThan(0);
      expect(new Set(links), path).toEqual(new Set([UPSTREAM_SOURCE_URL]));
    }
  );
});

describe("project files", () => {
  it("has the community and self-hosting docs", () => {
    for (const path of [
      "SELF-HOSTING.md",
      "SECURITY.md",
      "CODE_OF_CONDUCT.md",
      "CONTRIBUTING.md",
      ".github/pull_request_template.md",
    ]) {
      expect(existsSync(join(ROOT, path)), path).toBe(true);
      expect(read(path).trim().length, path).toBeGreaterThan(0);
    }
  });

  it("uses Contributor Covenant 2.1 with a filled-in contact", () => {
    const conduct = read("CODE_OF_CONDUCT.md");
    expect(conduct).toContain("Contributor Covenant");
    expect(conduct).toContain("version 2.1");
    expect(conduct).not.toContain("[INSERT CONTACT METHOD]");
  });

  it.each([".github/ISSUE_TEMPLATE/bug_report.yml", ".github/ISSUE_TEMPLATE/feature_request.yml"])(
    "%s is a valid issue form",
    (path) => {
      const form = parseYaml(read(path)) as {
        name?: unknown;
        description?: unknown;
        body?: unknown;
      };
      expect(typeof form.name).toBe("string");
      expect(typeof form.description).toBe("string");
      expect(Array.isArray(form.body) && form.body.length > 0).toBe(true);
    }
  );
});
