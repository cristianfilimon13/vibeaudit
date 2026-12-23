import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { chmod, mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from "fs/promises";
import { basename, join, resolve } from "path";
import { tmpdir } from "os";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn(), apiCall: vi.fn() },
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

const mockGetAuthSession = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api/helpers", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/helpers")>();
  return { ...original, getAuthSession: mockGetAuthSession };
});

import { GET } from "@/app/api/projects/discover/filesystem/route";
import { assertFilesystemRepoAllowed } from "@/lib/audit/tools/path-guard";
import { FS_BROWSE_MAX_ENTRIES } from "@/lib/repo/fs-browse";

const ENV_KEYS = ["FS_PROJECT_ROOT", "ALLOW_FILESYSTEM_PROJECTS", "CLONE_BASE_DIR"] as const;
const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string>> = {};

// tmpdir() on macOS sits behind a symlink (/var -> /private/var), so these
// tests also cover a root whose configured spelling differs from its realpath.
let root: string;
let outside: string;

beforeEach(async () => {
  vi.clearAllMocks();
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  root = await mkdtemp(join(tmpdir(), "vibeaudit-fs-browse-root-"));
  outside = await mkdtemp(join(tmpdir(), "vibeaudit-fs-browse-outside-"));
  process.env.FS_PROJECT_ROOT = root;
  process.env.ALLOW_FILESYSTEM_PROJECTS = "true";
  delete process.env.CLONE_BASE_DIR;
  mockGetAuthSession.mockResolvedValue({ user: { id: "user-1", role: "USER" } });
});

afterEach(async () => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  await rm(root, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
});

function req(path?: string) {
  const query = path === undefined ? "" : `?path=${encodeURIComponent(path)}`;
  return new NextRequest(`http://localhost/api/projects/discover/filesystem${query}`);
}

async function listing(path?: string) {
  const res = await GET(req(path));
  return { status: res.status, body: await res.json() };
}

function names(body: { entries: Array<{ name: string }> }) {
  return body.entries.map((entry) => entry.name);
}

describe("GET /api/projects/discover/filesystem", () => {
  it("requires a session", async () => {
    mockGetAuthSession.mockResolvedValue(null);
    expect((await GET(req())).status).toBe(401);
  });

  it("works for a USER, not only an ADMIN", async () => {
    await mkdir(join(root, "repo-a"));
    const { status, body } = await listing();
    expect(status).toBe(200);
    expect(names(body)).toEqual(["repo-a"]);
  });

  it("refuses when filesystem projects are off", async () => {
    process.env.ALLOW_FILESYSTEM_PROJECTS = "false";
    const { status, body } = await listing();
    expect(status).toBe(403);
    expect(body.code).toBe("filesystem_disabled");
  });

  it("refuses when FS_PROJECT_ROOT is blank", async () => {
    process.env.FS_PROJECT_ROOT = "  ";
    const { status, body } = await listing();
    expect(status).toBe(403);
    expect(body.code).toBe("no_root");
  });

  it("reports a root that does not exist on disk", async () => {
    process.env.FS_PROJECT_ROOT = join(root, "missing");
    const { status, body } = await listing();
    expect(status).toBe(409);
    expect(body.code).toBe("root_missing");
  });

  it("lists the root folders sorted, without files, dot folders or node_modules", async () => {
    await mkdir(join(root, "zeta"));
    await mkdir(join(root, "alpha"));
    await mkdir(join(root, ".cache"));
    await mkdir(join(root, "node_modules"));
    await writeFile(join(root, "notes.txt"), "not a folder\n");

    const { status, body } = await listing();

    expect(status).toBe(200);
    expect(body.root).toBe(resolve(root));
    expect(body.path).toBe(resolve(root));
    expect(body.parent).toBeNull();
    expect(body.truncated).toBe(false);
    expect(body.entries).toEqual([
      { name: "alpha", path: join(root, "alpha"), isGitRepo: false },
      { name: "zeta", path: join(root, "zeta"), isGitRepo: false },
    ]);
  });

  it("flags git repos, with a .git folder or a .git file", async () => {
    await mkdir(join(root, "plain"));
    await mkdir(join(root, "repo", ".git"), { recursive: true });
    await mkdir(join(root, "worktree"));
    await writeFile(join(root, "worktree", ".git"), "gitdir: /elsewhere\n");

    const { body } = await listing();

    expect(body.entries).toEqual([
      expect.objectContaining({ name: "plain", isGitRepo: false }),
      expect.objectContaining({ name: "repo", isGitRepo: true }),
      expect.objectContaining({ name: "worktree", isGitRepo: true }),
    ]);
  });

  it("lists a subfolder with paths under the configured root and a parent", async () => {
    await mkdir(join(root, "clients", "acme"), { recursive: true });

    const { status, body } = await listing(join(root, "clients"));

    expect(status).toBe(200);
    expect(body.path).toBe(join(root, "clients"));
    expect(body.parent).toBe(resolve(root));
    expect(body.entries).toEqual([
      { name: "acme", path: join(root, "clients", "acme"), isGitRepo: false },
    ]);
  });

  it("refuses a path outside the root", async () => {
    const { status, body } = await listing(outside);
    expect(status).toBe(403);
    expect(body.code).toBe("outside_root");
  });

  it("refuses a .. traversal out of the root", async () => {
    await mkdir(join(root, "inner"));
    const { status, body } = await listing(`${root}/inner/../..`);
    expect(status).toBe(403);
    expect(body.code).toBe("outside_root");
  });

  // The answer for a path outside the root must not depend on what is on the
  // disk there, or the browser tells any signed-in user which paths exist.
  describe("a path outside the root answers the same, whatever is on the disk", () => {
    const refused = { status: 403, body: { error: "outside_root", code: "outside_root" } };

    it("refuses a missing path outside the root", async () => {
      expect(await listing(join(outside, "missing"))).toEqual(refused);
      expect(await listing(`${root}/../missing-${basename(root)}`)).toEqual(refused);
    });

    it("refuses a path outside the root that links back into it", async () => {
      await mkdir(join(root, "repo"));
      await symlink(join(root, "repo"), join(outside, "alias"));
      expect(await listing(join(outside, "alias"))).toEqual(refused);
    });

    it("refuses an existing and a missing path under a link to a folder outside", async () => {
      await mkdir(join(outside, "secret-repo"));
      await symlink(outside, join(root, "escape"));
      expect(await listing(join(root, "escape", "secret-repo"))).toEqual(refused);
      expect(await listing(join(root, "escape", "missing"))).toEqual(refused);
      expect(await listing(join(root, "escape", "missing", "deeper"))).toEqual(refused);
    });

    it("refuses a path under a link to outside with a file, or nothing, in the middle", async () => {
      await writeFile(join(outside, "passwords.txt"), "not a folder\n");
      await symlink(outside, join(root, "escape"));
      expect(await listing(join(root, "escape", "passwords.txt", "missing"))).toEqual(refused);
      expect(await listing(join(root, "escape", "no-such-file", "missing"))).toEqual(refused);
    });

    it("refuses a path behind an unreadable folder or a link loop outside", async () => {
      await mkdir(join(outside, "private"));
      await symlink(join(outside, "loop"), join(outside, "loop"));
      await symlink(outside, join(root, "escape"));
      await chmod(join(outside, "private"), 0o000);
      try {
        expect(await listing(join(root, "escape", "private", "x"))).toEqual(refused);
        expect(await listing(join(root, "escape", "loop", "x"))).toEqual(refused);
      } finally {
        await chmod(join(outside, "private"), 0o700);
      }
    });

    // As raw text, <root>/../<name>/../<root> resolves only when <name> exists.
    it("does not show a neighbor of the root through a .. round trip", async () => {
      const roundTrip = (name: string) => `${root}/../${name}/../${basename(root)}`;
      const existing = await listing(roundTrip(basename(outside)));
      const missing = await listing(roundTrip(`missing-${basename(outside)}`));
      expect(existing.status).toBe(200);
      expect(missing).toEqual(existing);
    });

    it("refuses the clone path before the first clone and through a link back into the root", async () => {
      const clones = join(root, "clones");
      process.env.CLONE_BASE_DIR = clones;
      expect(await listing(join(clones, "missing"))).toEqual(refused);
      await mkdir(clones);
      await symlink(root, join(clones, "back"));
      expect(await listing(join(clones, "back"))).toEqual(refused);
    });

    it("refuses an existing and a missing path inside the clone base", async () => {
      await mkdir(join(root, "clones", "project-1"), { recursive: true });
      process.env.CLONE_BASE_DIR = join(root, "clones");
      expect(await listing(join(root, "clones", "project-1"))).toEqual(refused);
      expect(await listing(join(root, "clones", "missing"))).toEqual(refused);
    });
  });

  it("accepts the configured and the real spelling of a root behind a link", async () => {
    await mkdir(join(root, "repo"));
    const link = join(outside, "root-link");
    await symlink(root, link);
    process.env.FS_PROJECT_ROOT = link;

    for (const spelling of [link, await realpath(root)]) {
      const { status, body } = await listing(join(spelling, "repo"));
      expect(status).toBe(200);
      expect(body.path).toBe(join(link, "repo"));
      expect((await listing(join(spelling, "missing"))).status).toBe(404);
    }
  });

  // Parity with the create guard: assertFilesystemRepoAllowed refuses every
  // path whose root-relative form starts with "..", so the browser must not
  // offer one that POST /api/projects would then refuse.
  it("refuses a folder under a top-level ..-prefixed folder, like the create guard", async () => {
    await mkdir(join(root, "..notes", "repo"), { recursive: true });
    await expect(assertFilesystemRepoAllowed(join(root, "..notes", "repo"))).rejects.toThrow();

    const { status, body } = await listing(join(root, "..notes"));
    expect(status).toBe(403);
    expect(body.code).toBe("outside_root");
  });

  it("hides a symlink into a ..-prefixed folder, like the create guard", async () => {
    await mkdir(join(root, "..notes", "repo"), { recursive: true });
    await symlink(join(root, "..notes", "repo"), join(root, "notes-link"));
    await mkdir(join(root, "real"));

    const { body } = await listing();

    expect(names(body)).toEqual(["real"]);
  });

  it("offers only folders that the create guard accepts", async () => {
    await mkdir(join(root, "real", "repo"), { recursive: true });
    await symlink(join(root, "real", "repo"), join(root, "shortcut"));

    const { body } = await listing();

    for (const entry of body.entries as Array<{ path: string }>) {
      await expect(assertFilesystemRepoAllowed(entry.path)).resolves.toBeTruthy();
    }
  });

  it("keeps a path byte for byte, trailing space included", async () => {
    await mkdir(join(root, "app ", "inner"), { recursive: true });
    await mkdir(join(root, "app"));

    const { status, body } = await listing(join(root, "app "));

    expect(status).toBe(200);
    expect(body.path).toBe(join(root, "app "));
    expect(names(body)).toEqual(["inner"]);
  });

  it("hides a symlink that points outside the root and refuses to open it", async () => {
    await mkdir(join(outside, "secret-repo"));
    await symlink(outside, join(root, "escape"));
    await mkdir(join(root, "real"));

    const top = await listing();
    expect(names(top.body)).toEqual(["real"]);

    const { status, body } = await listing(join(root, "escape"));
    expect(status).toBe(403);
    expect(body.code).toBe("outside_root");
  });

  it("lists a symlink that points to a folder inside the root", async () => {
    await mkdir(join(root, "real", "repo"), { recursive: true });
    await symlink(join(root, "real", "repo"), join(root, "shortcut"));

    const { body } = await listing();

    expect(names(body)).toEqual(["real", "shortcut"]);
  });

  it("hides a broken symlink", async () => {
    await symlink(join(root, "gone"), join(root, "dangling"));
    const { status, body } = await listing();
    expect(status).toBe(200);
    expect(body.entries).toEqual([]);
  });

  it("reserves the entire missing clone path through an in-root alias in either spelling", async () => {
    const folder = join(root, "nested");
    const alias = join(root, "alias");
    await mkdir(folder);
    await symlink(folder, alias);
    for (const [configured, requested] of [[folder, alias], [alias, folder]]) {
      process.env.CLONE_BASE_DIR = join(configured, "future", "clones");
      expect(await listing(join(requested, "future", "clones", "repo"))).toMatchObject({
        status: 403, body: { code: "outside_root" },
      });
      expect(await listing(join(requested, "future", "nearby"))).toMatchObject({
        status: 404, body: { code: "not_found" },
      });
    }
  });

  it("reserves a missing clone base under both spellings of a symlinked root", async () => {
    const alias = join(outside, "root-link");
    await symlink(root, alias);
    vi.stubEnv("FS_PROJECT_ROOT", alias);
    try {
      const roots = [alias, await realpath(root)];
      for (const configured of roots) {
        vi.stubEnv("CLONE_BASE_DIR", join(configured, "clones"));
        for (const spelling of roots) {
          const response = await listing(join(spelling, "clones", "future"));
          expect(response).toMatchObject({ status: 403, body: { code: "outside_root" } });
        }
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("hides the clone base directory and refuses to open it", async () => {
    await mkdir(join(root, "clones", "project-1"), { recursive: true });
    await mkdir(join(root, "repo"));
    process.env.CLONE_BASE_DIR = join(root, "clones");

    const top = await listing();
    expect(names(top.body)).toEqual(["repo"]);

    const { status, body } = await listing(join(root, "clones", "project-1"));
    expect(status).toBe(403);
    expect(body.code).toBe("outside_root");
  });

  // The clone exclusion must cover every real descendant. A ".."-prefix rule
  // (right for the root bound, where it refuses more) would let a folder named
  // "..x" inside the clone base through.
  it("refuses a ..-prefixed folder inside the clone base, and hides a link to it", async () => {
    await mkdir(join(root, "clones", "..private", "project-1"), { recursive: true });
    await symlink(join(root, "clones", "..private"), join(root, "alias"));
    await mkdir(join(root, "repo"));
    process.env.CLONE_BASE_DIR = join(root, "clones");

    const top = await listing();
    expect(names(top.body)).toEqual(["repo"]);

    const { status, body } = await listing(join(root, "clones", "..private"));
    expect(status).toBe(403);
    expect(body.code).toBe("outside_root");
  });

  // Without CLONE_BASE_DIR the workers clone into ./repos (getCloneBaseDir).
  it("hides the default ./repos clone base when CLONE_BASE_DIR is unset", async () => {
    await mkdir(join(root, "repos", "project-1"), { recursive: true });
    await mkdir(join(root, "app"));
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);

    try {
      const top = await listing();
      expect(names(top.body)).toEqual(["app"]);

      const { status, body } = await listing(join(root, "repos", "project-1"));
      expect(status).toBe(403);
      expect(body.code).toBe("outside_root");
    } finally {
      cwd.mockRestore();
    }
  });

  // resolve() drops "link/.." as text, realpath() follows the link first: the
  // two spellings of the root point at different folders.
  it("offers real paths when the configured root has a symlink followed by ..", async () => {
    await mkdir(join(root, "a", "b"), { recursive: true });
    await mkdir(join(root, "a", "repo"));
    await symlink(join(root, "a", "b"), join(root, "link"));
    process.env.FS_PROJECT_ROOT = `${join(root, "link")}/..`;

    const { status, body } = await listing();

    expect(status).toBe(200);
    expect(names(body)).toEqual(["b", "repo"]);
    for (const entry of body.entries as Array<{ path: string }>) {
      expect((await stat(entry.path)).isDirectory()).toBe(true);
      await expect(assertFilesystemRepoAllowed(entry.path)).resolves.toBeTruthy();
    }
  });

  it("returns 404 for a path that does not exist", async () => {
    const { status, body } = await listing(join(root, "missing"));
    expect(status).toBe(404);
    expect(body.code).toBe("not_found");
  });

  it("returns 404 for a broken link inside the root", async () => {
    await symlink(join(outside, "gone"), join(root, "dangling"));
    const { status, body } = await listing(join(root, "dangling"));
    expect(status).toBe(404);
    expect(body.code).toBe("not_found");
  });

  it("returns 404 for a missing path deeper inside the root", async () => {
    await mkdir(join(root, "clients"));
    await writeFile(join(root, "notes.txt"), "text\n");
    for (const path of ["clients/missing/deeper", "notes.txt/missing"]) {
      const { status, body } = await listing(join(root, path));
      expect(status).toBe(404);
      expect(body.code).toBe("not_found");
    }
  });

  it("returns 400 for a file", async () => {
    await writeFile(join(root, "notes.txt"), "text\n");
    const { status, body } = await listing(join(root, "notes.txt"));
    expect(status).toBe(400);
    expect(body.code).toBe("not_a_directory");
  });

  it("rejects a relative path", async () => {
    const { status, body } = await listing("repo");
    expect(status).toBe(400);
    expect(body.error).toBe("Validation failed");
  });

  // The work bound itself is pinned in tests/unit/repo/fs-browse-take-first.test.ts.
  it("caps a large folder in name order and says so", async () => {
    await Promise.all(
      Array.from({ length: FS_BROWSE_MAX_ENTRIES + 200 }, (_, index) =>
        mkdir(join(root, `repo-${String(index).padStart(4, "0")}`)),
      ),
    );

    const { status, body } = await listing();

    expect(status).toBe(200);
    expect(body.entries).toHaveLength(FS_BROWSE_MAX_ENTRIES);
    expect(body.entries[0].name).toBe("repo-0000");
    expect(body.entries.at(-1).name).toBe(
      `repo-${String(FS_BROWSE_MAX_ENTRIES - 1).padStart(4, "0")}`,
    );
    expect(body.truncated).toBe(true);
  });
});
