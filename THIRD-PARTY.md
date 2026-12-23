# Third-party software in VibeAudit

The source release contains VibeAudit, its dependency manifests and build instructions. Building the Docker stack downloads additional software. The [VibeAudit license](./LICENSE) covers VibeAudit's own code. Third-party packages, tools and services retain their own terms.

## Audit tools

The web and worker images install the tools pinned in the [CLI lockfile](./docker/agent-clis/package-lock.json). Use your own accounts. A CLI login lives on a volume shared by the two services. Keep an instance within one trust group.

| Tool | Terms and use |
|---|---|
| Claude Code | [Anthropic's license and terms](https://code.claude.com/docs/en/legal-and-compliance) apply. Review the commercial terms and conditions for products that preinstall or run Claude Code. Keep the binary and its authentication methods intact. Each end user must authenticate and pay for their own usage. |
| Codex CLI | [Apache-2.0](https://github.com/openai/codex/blob/main/LICENSE). The CLI license is separate from the terms of the account or API used for inference. |
| Opengrep | The worker installs the [pinned binary](./scripts/checklist/install-opengrep.sh) for the experimental checklist engine. [Opengrep](https://github.com/opengrep/opengrep) uses LGPL-2.1. Check the terms and provenance of any rule packs separately. |

## Application and build dependencies

Use the [application lockfile](./package-lock.json) for the exact dependency graph and [the build inventory](./SELF-HOSTING.md#what-the-build-downloads) for other downloads. The lockfile includes optional packages for several platforms. The following items merit a separate check when packaging a release.

| Component | What to check |
|---|---|
| [Sentry CLI](https://github.com/getsentry/sentry-cli) | The pinned package includes the Functional Source License 1.1 with a future MIT license. Review the permitted-purpose and redistribution terms of the installed version, including native packages. |
| [ELK.js](https://github.com/kieler/elkjs) | EPL-2.0. Preserve the license and the source information for distributed copies. |
| [caniuse-lite](https://github.com/browserslist/caniuse-lite) | The browser support data uses CC BY 4.0. Retain attribution and identify changes if distributing the data. |
| [sharp and libvips](https://sharp.pixelplumbing.com/install/) | The native package includes components under different licenses, including LGPL-3.0-or-later. Review the notices bundled for the actual target platform. |

## Before distributing a built image

Inventory the files in each final image, including base system packages, fonts, native libraries, command-line tools and the installed JavaScript packages. Preserve the applicable licenses and notices. Provide the corresponding source or other required materials for the versions shipped. Check any commercial terms before distributing third-party binaries. A local source build and an image published for others have different distribution requirements.
