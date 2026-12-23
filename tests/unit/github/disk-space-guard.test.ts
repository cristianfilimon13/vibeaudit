import { describe, it, expect, vi, beforeEach } from "vitest";

// checkDiskSpace requires free space ≥ (repoSizeKb × 1024 × 3) +
// 200 MB headroom, else throws DiskSpaceError before any clone.

const fsMocks = vi.hoisted(() => ({
  mkdir: vi.fn(async () => undefined),
  statfs: vi.fn(),
  access: vi.fn(async () => undefined),
  rm: vi.fn(async () => undefined),
}));
vi.mock("fs/promises", () => ({ ...fsMocks, default: fsMocks }));
vi.mock("simple-git", () => ({ simpleGit: vi.fn(() => ({ raw: vi.fn(), remote: vi.fn() })) }));
vi.mock("@/lib/env", () => ({ validateEnv: () => ({ CLONE_BASE_DIR: "/tmp/test-repos" }) }));
vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("@/lib/crypto/token-encryption", () => ({ maskToken: () => "ghp_***" }));
vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: () => ({ set: vi.fn(), get: vi.fn(), del: vi.fn(), exists: vi.fn() }),
}));
vi.mock("@/lib/github/app-client", () => ({ withInstallationAuth: vi.fn() }));

import { checkDiskSpace, DiskSpaceError } from "@/lib/github/repo-manager";

const HEADROOM = 200 * 1024 * 1024;

function statfsWith(availableBytes: number) {
  fsMocks.statfs.mockResolvedValue({ bsize: 1, bavail: availableBytes });
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("checkDiskSpace", () => {
  it("throws DiskSpaceError when free space is below the requirement", async () => {
    const repoSizeKb = 100_000; // ~100 MB
    const required = repoSizeKb * 1024 * 3 + HEADROOM;
    statfsWith(required - 1);

    await expect(checkDiskSpace(repoSizeKb, "/tmp/test-repos")).rejects.toBeInstanceOf(
      DiskSpaceError
    );
  });

  it("passes when free space meets the requirement exactly (boundary)", async () => {
    const repoSizeKb = 0; // required == headroom
    statfsWith(HEADROOM);

    await expect(checkDiskSpace(repoSizeKb, "/tmp/test-repos")).resolves.toBeUndefined();
  });

  it("throws one byte below the boundary", async () => {
    statfsWith(HEADROOM - 1);

    await expect(checkDiskSpace(0, "/tmp/test-repos")).rejects.toBeInstanceOf(
      DiskSpaceError
    );
  });

  it("ensures the clone base dir exists before statfs", async () => {
    statfsWith(HEADROOM * 10);

    await checkDiskSpace(0, "/tmp/test-repos");

    expect(fsMocks.mkdir).toHaveBeenCalledWith("/tmp/test-repos", { recursive: true });
  });

  it("DiskSpaceError message contains disk_full", () => {
    const err = new DiskSpaceError(1000, 10);
    expect(err.message).toContain("disk_full");
  });
});
