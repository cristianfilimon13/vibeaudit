/**
 * The one Opengrep build every compiled check runs on.
 *
 * The version and the sha256 of each platform binary are pinned together.
 * `verifyOpengrepBinary()` refuses any binary that does not match both, so a
 * rule compiled and validated on a laptop runs on the exact same engine in the
 * worker image.
 *
 * Source: GitHub release `v1.30.0` of opengrep/opengrep, assets
 * `opengrep_osx_arm64`, `opengrep_musllinux_x86` and `opengrep_musllinux_aarch64`
 * (hashes computed on download and checked against the release's published
 * digests).
 *
 * Bumping the version = new version + all three hashes, here AND in
 * `scripts/checklist/install-opengrep.sh`. A unit test fails when the two drift.
 */
export const OPENGREP_VERSION = "1.30.0";

export type OpengrepPlatform =
  | "darwin-arm64"
  | "linux-x64-musl"
  | "linux-arm64-musl";

export const OPENGREP_SHA256: Record<OpengrepPlatform, string> = {
  "darwin-arm64":
    "0f5bc3dec09d995c61331a4017b856ede508f90d95b018d95f1dc6166be89fdd",
  "linux-x64-musl":
    "ee21fa70714531e1eccbcb50993a871e198fb0f4ade254ef7636c433304fe4bd",
  "linux-arm64-musl":
    "937d0f35fc05af8877f5f34e04465f2466a8da3c33c2a0d510b8a896383354ef",
};
