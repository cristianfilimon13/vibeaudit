import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FilesystemSource } from "@/components/redesign/projects/new/source-picker";

// The Filesystem card on /projects/new follows the same checks as
// POST /api/projects (assertFilesystemRepoAllowed): ALLOW_FILESYSTEM_PROJECTS,
// on by default, and a non-blank FS_PROJECT_ROOT. When the card is off, the page
// says which of the two stops it, so the user knows what to set.
const authMock = vi.hoisted(() => vi.fn());
const countMock = vi.hoisted(() => vi.fn());
const backendStatusMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/auth", () => ({ auth: authMock }));
vi.mock("@/lib/prisma", () => ({
  prisma: { githubInstallation: { count: countMock } },
}));
vi.mock("@/lib/audit/backend", () => ({ getAuditBackendStatus: backendStatusMock }));
vi.mock("@/app/(dashboard)/projects/new/new-project-client", () => ({
  NewProjectClient: () => null,
}));

import NewProjectPage from "@/app/(dashboard)/projects/new/page";
import { GITHUB_APP_ENV_KEYS } from "@/lib/env";

const original = { ...process.env };

beforeEach(() => {
  process.env = { ...original };
  delete process.env.ALLOW_FILESYSTEM_PROJECTS;
  delete process.env.FS_PROJECT_ROOT;
  delete process.env.AUDIT_AUTO_START_ENABLED;
  for (const key of GITHUB_APP_ENV_KEYS) delete process.env[key];
  authMock.mockResolvedValue({ user: { id: "user-1" } });
  countMock.mockResolvedValue(0);
  backendStatusMock.mockReset();
  backendStatusMock.mockResolvedValue({
    engine: "codex_cli",
    backend: "codex_cli",
    source: "database",
    available: true,
    error: null,
  });
});

afterAll(() => {
  process.env = original;
});

async function renderedFilesystem(): Promise<FilesystemSource> {
  const element = await NewProjectPage();
  return (element.props as { filesystem: FilesystemSource }).filesystem;
}

describe("NewProjectPage — Filesystem source card", () => {
  it("enables the card when FS_PROJECT_ROOT is set and ALLOW_FILESYSTEM_PROJECTS is unset", async () => {
    process.env.FS_PROJECT_ROOT = "/srv/code";
    expect(await renderedFilesystem()).toEqual({ enabled: true, root: "/srv/code" });
  });

  it("passes the trimmed root, the value the path guard uses", async () => {
    process.env.FS_PROJECT_ROOT = "  /srv/code  ";
    expect(await renderedFilesystem()).toEqual({ enabled: true, root: "/srv/code" });
  });

  it("disables the card and names the missing root when FS_PROJECT_ROOT is blank", async () => {
    process.env.FS_PROJECT_ROOT = "   ";
    expect(await renderedFilesystem()).toEqual({ enabled: false, reason: "no_root" });
  });

  it("disables the card when ALLOW_FILESYSTEM_PROJECTS is false, even with a root", async () => {
    process.env.ALLOW_FILESYSTEM_PROJECTS = "false";
    process.env.FS_PROJECT_ROOT = "/srv/code";
    expect(await renderedFilesystem()).toEqual({ enabled: false, reason: "disabled" });
  });
});

function configureGithubApp() {
  process.env.GITHUB_APP_ID = "1";
  process.env.GITHUB_APP_PRIVATE_KEY_BASE64 = Buffer.from(
    "-----BEGIN RSA PRIVATE KEY-----\nx\n-----END RSA PRIVATE KEY-----\n"
  ).toString("base64");
  process.env.GITHUB_APP_CLIENT_ID = "Iv1.test";
  process.env.GITHUB_APP_CLIENT_SECRET = "secret";
  process.env.GITHUB_APP_WEBHOOK_SECRET = "whsec";
  process.env.GITHUB_APP_SLUG = "vibeaudit-test";
}

async function renderedGithubProps(): Promise<{
  githubAppSlug: unknown;
  canCreateGithubApp: unknown;
}> {
  const element = await NewProjectPage();
  const props = element.props as { githubAppSlug: unknown; canCreateGithubApp: unknown };
  return { githubAppSlug: props.githubAppSlug, canCreateGithubApp: props.canCreateGithubApp };
}

// The source picker shows the App card only when the instance has an App, and
// offers the App setup only to the super-admin of an instance without one
// (the same rule as the Settings page).
describe("NewProjectPage — GitHub App source", () => {
  it("passes no slug and no setup to a user when the instance has no App", async () => {
    authMock.mockResolvedValue({ user: { id: "user-1", isSuperAdmin: false } });
    expect(await renderedGithubProps()).toEqual({
      githubAppSlug: null,
      canCreateGithubApp: false,
    });
  });

  // An env file can keep GITHUB_APP_SLUG="" with the App off. The empty
  // string must not reach the client as an App slug.
  it("treats an empty GITHUB_APP_SLUG as no App", async () => {
    process.env.GITHUB_APP_SLUG = "";
    expect((await renderedGithubProps()).githubAppSlug).toBeNull();
  });

  it("offers the App setup to the super-admin of an instance without an App", async () => {
    authMock.mockResolvedValue({ user: { id: "admin-1", isSuperAdmin: true } });
    expect(await renderedGithubProps()).toEqual({
      githubAppSlug: null,
      canCreateGithubApp: true,
    });
  });

  it("passes the slug and no setup once the instance has an App", async () => {
    configureGithubApp();
    authMock.mockResolvedValue({ user: { id: "admin-1", isSuperAdmin: true } });
    expect(await renderedGithubProps()).toEqual({
      githubAppSlug: "vibeaudit-test",
      canCreateGithubApp: false,
    });
  });
});

async function renderedRunProps(): Promise<{
  engineChoice: unknown;
  autoStartEnabled: unknown;
}> {
  const element = await NewProjectPage();
  const props = element.props as { engineChoice: unknown; autoStartEnabled: unknown };
  return { engineChoice: props.engineChoice, autoStartEnabled: props.autoStartEnabled };
}

// Step 3 offers Save & run only while the server starts runs on create, and the
// engine picker only to a super-admin (POST /api/projects ignores anyone else's).
describe("NewProjectPage — first audit", () => {
  it("gives a super-admin the picker, set to the configured engine", async () => {
    authMock.mockResolvedValue({ user: { id: "admin-1", isSuperAdmin: true } });
    expect((await renderedRunProps()).engineChoice).toEqual({ defaultEngine: "codex_cli" });
  });

  it("gives any other user no picker and reads no backend", async () => {
    authMock.mockResolvedValue({ user: { id: "user-1", isSuperAdmin: false } });
    expect((await renderedRunProps()).engineChoice).toBeNull();
    expect(backendStatusMock).not.toHaveBeenCalled();
  });

  it("passes the auto-start switch, on by default", async () => {
    expect((await renderedRunProps()).autoStartEnabled).toBe(true);
    process.env.AUDIT_AUTO_START_ENABLED = "false";
    expect((await renderedRunProps()).autoStartEnabled).toBe(false);
  });
});
