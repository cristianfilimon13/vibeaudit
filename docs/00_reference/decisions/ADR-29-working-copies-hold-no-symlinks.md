# ADR-29 — Working copies hold no symlinks

- **Status:** Accepted
- **Date:** 2026-12-09
- **Amends:** ADR-08

## Context

ADR-08 left one item open: the read tools of the CLI see every file the OS user can read. The working copy is the way in. The GitHub clone checks out symlinks (`core.symlinks` is true by default), and `copyTree` recreates them for a filesystem source. A committed link to `/etc/hosts` or to the app's own config makes a host file look like a repository file to every reader: the CLI engines, Opengrep, the graph indexer. The SDK tools resolve the real path (ADR-11); the CLIs and the external binaries do not.

## Decision

- No working copy contains a symlink.
- Every git clone of a working copy (the GitHub clone and the local clone of a filesystem source) runs with `-c core.symlinks=false`. Git writes each link as a plain file whose content is the link target.
- `copyTree` writes a link the same way: a plain file with the target as text.
- A clone or a copy whose git config does not have `core.symlinks=false` is rebuilt from scratch at its first use. The design does not rely on `reset --hard` to rewrite the links of an old clone.

## Consequences

- No reader reaches a host file through a path inside the repository, whatever the CLI version or its permission model.
- An internal link (`README -> docs/README.md`) becomes a one-line text file. The auditor can report it as a broken file.
- The first use of each project after the release clones once more.
- A model can still ask its CLI for an absolute host path. That limit stays with the CLI sandbox and with ADR-08.

## Detail

The code: `src/lib/repo/fs-working-copy.ts` and `src/lib/github/repo-manager.ts`. Operator notes: `SELF-HOSTING.md`.
