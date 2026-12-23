# ADR-03 — Git receives the GitHub token through the environment, never in the URL

- **Status:** Accepted
- **Date:** 2026-12-05

## Context

The app runs `git clone`, `git fetch` and `git ls-remote` against GitHub with a personal access token or an App installation token. Git accepts a token inside the remote URL. A URL is part of the command's arguments, and every process on the host can read the arguments of another process. Git also stores the remote URL in `.git/config` of the working copy, and the audit engines read the working copy.

## Decision

- A remote URL never holds a credential. Clone, fetch and ls-remote use the plain `https://github.com/<owner>/<repo>.git`.
- The token reaches git as an HTTP header, through the environment of that one command:
  `GIT_CONFIG_COUNT=2`, `GIT_CONFIG_KEY_0=http.https://github.com/.extraheader`, `GIT_CONFIG_VALUE_0=Authorization: Basic <base64 of "x-access-token:<token>">`, `GIT_CONFIG_KEY_1=credential.helper`, `GIT_CONFIG_VALUE_1=` (empty), `GIT_TERMINAL_PROMPT=0`.
- No credential helper runs and git never prompts. When GitHub refuses the token, git would otherwise ask the helpers of the host config (osxkeychain, `store`, Git Credential Manager) for the operator's own GitHub login, send it, and erase it when GitHub refuses it too. The empty `credential.helper` clears every helper the host config names. The command then fails with the error "GitHub rejected the token for this repository", not git's "could not read Username".
- Only the simple-git instance that runs the network commands allows these variables (`allowEnvironment`) and the `credential.helper` key (`allowConfig`). No other simple-git instance gets the permissions.
- A personal access token and an installation token use the same path.
- Every fetch sets `origin` to the plain URL before it runs.

## Consequences

- The token is not in the process arguments and not in `.git/config`. This also holds when a clone fails midway.
- A working copy from before this decision loses a stored credential at its first fetch.
- A process of the same OS user can still read the environment of the git process. The narrow, read-only installation token (ADR-04) bounds what such a read gives.
- Git 2.31 or later is necessary (`GIT_CONFIG_COUNT`). The Docker image has it. An install without Docker must check the version.
- A new major version of simple-git can change its environment guard. The regression test that reads the arguments of the git command fails then.
- A new git network command must use the same simple-git instance. Never build a URL with a credential.

## Detail

The code: `src/lib/github/repo-manager.ts`.
