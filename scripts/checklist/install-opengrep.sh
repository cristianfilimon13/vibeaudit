#!/bin/sh
# Install the pinned Opengrep binary.
#
# Usage:
#   bash scripts/checklist/install-opengrep.sh                  # dev install
#   sh scripts/checklist/install-opengrep.sh --prefix /usr/local/bin   # worker image
#
# Without --prefix the binary lands in
#   ~/.local/share/vibeaudit/opengrep/<version>/opengrep
# which is the dev fallback path in src/lib/checklist/opengrep/run.ts.
#
# The script downloads the release asset for this platform, checks its sha256
# against the pinned value, and refuses anything else. It is idempotent: a
# binary that is already in place with the right hash is left alone.
#
# POSIX sh on purpose: the worker image is Alpine (busybox sh, no bash).
#
# The version and the three hashes MUST match
# src/lib/checklist/opengrep/version.ts. A unit test
# (tests/unit/lib/checklist/opengrep-run.test.ts) fails when they drift.
set -eu

OPENGREP_VERSION="1.30.0"
SHA256_DARWIN_ARM64="0f5bc3dec09d995c61331a4017b856ede508f90d95b018d95f1dc6166be89fdd"
SHA256_LINUX_X64_MUSL="ee21fa70714531e1eccbcb50993a871e198fb0f4ade254ef7636c433304fe4bd"
SHA256_LINUX_ARM64_MUSL="937d0f35fc05af8877f5f34e04465f2466a8da3c33c2a0d510b8a896383354ef"
RELEASE_URL="https://github.com/opengrep/opengrep/releases/download/v${OPENGREP_VERSION}"

die() {
  echo "install-opengrep: $*" >&2
  exit 1
}

usage() {
  cat <<EOF
Usage: install-opengrep.sh [--prefix <dir>]

Installs Opengrep ${OPENGREP_VERSION} (version and sha256 pinned).
  --prefix <dir>  install as <dir>/opengrep
                  (default: \$HOME/.local/share/vibeaudit/opengrep/${OPENGREP_VERSION}/opengrep)
EOF
}

prefix=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --prefix)
      [ "$#" -ge 2 ] || die "--prefix needs a directory"
      prefix="$2"
      shift 2
      ;;
    --prefix=*)
      prefix="${1#--prefix=}"
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      usage >&2
      die "unknown argument: $1"
      ;;
  esac
done

os="$(uname -s)"
arch="$(uname -m)"
case "${os}/${arch}" in
  Darwin/arm64)
    asset="opengrep_osx_arm64"
    expected_sha="$SHA256_DARWIN_ARM64"
    ;;
  Linux/x86_64 | Linux/amd64)
    asset="opengrep_musllinux_x86"
    expected_sha="$SHA256_LINUX_X64_MUSL"
    ;;
  Linux/aarch64 | Linux/arm64)
    asset="opengrep_musllinux_aarch64"
    expected_sha="$SHA256_LINUX_ARM64_MUSL"
    ;;
  *)
    die "unsupported platform ${os}/${arch} (pinned builds: darwin-arm64, linux-x64-musl, linux-arm64-musl)"
    ;;
esac

if [ -n "$prefix" ]; then
  dest_dir="$prefix"
else
  [ -n "${HOME:-}" ] || die "HOME is not set; pass --prefix <dir>"
  dest_dir="${HOME}/.local/share/vibeaudit/opengrep/${OPENGREP_VERSION}"
fi
dest="${dest_dir}/opengrep"

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d ' ' -f 1
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | cut -d ' ' -f 1
  else
    die "need sha256sum or shasum to verify the download"
  fi
}

download() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 3 --retry-delay 2 -o "$2" "$1"
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O "$2" "$1"
  else
    die "need curl or wget to download ${1}"
  fi
}

if [ -f "$dest" ] && [ "$(sha256_of "$dest")" = "$expected_sha" ]; then
  echo "opengrep ${OPENGREP_VERSION} already installed at ${dest} (sha256 ok)"
  exit 0
fi

tmp=""
check_home=""
cleanup() {
  if [ -n "$tmp" ]; then rm -f "$tmp"; fi
  if [ -n "$check_home" ]; then rm -rf "$check_home"; fi
}
trap cleanup EXIT
trap 'exit 130' INT TERM

mkdir -p "$dest_dir"
tmp="${dest_dir}/.opengrep.download.$$"

echo "downloading ${RELEASE_URL}/${asset}"
download "${RELEASE_URL}/${asset}" "$tmp"

actual_sha="$(sha256_of "$tmp")"
if [ "$actual_sha" != "$expected_sha" ]; then
  die "sha256 mismatch for ${asset}: expected ${expected_sha}, got ${actual_sha}"
fi
chmod 0755 "$tmp"

# The binary unpacks its runtime (~250 MB) into $HOME/.cache on first run, so
# the version check runs in a throwaway HOME. Otherwise the check would leave
# that cache in the image layer or in the operator's real home.
check_home="$(mktemp -d)"
if ! version_out="$(env HOME="$check_home" "$tmp" --version 2>&1)"; then
  die "${asset} does not run on this machine: ${version_out}"
fi
found_version="$(printf '%s\n' "$version_out" | tail -n 1 | tr -d '[:space:]')"
if [ "$found_version" != "$OPENGREP_VERSION" ]; then
  die "${asset} reports version ${found_version}, expected ${OPENGREP_VERSION}"
fi

mv -f "$tmp" "$dest"
tmp=""

echo "opengrep ${OPENGREP_VERSION} installed at ${dest} (sha256 ${expected_sha})"
