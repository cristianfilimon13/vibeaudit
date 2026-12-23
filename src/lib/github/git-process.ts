import { spawnCliProcess } from "@/lib/audit/cli-process";
import { raceAbort } from "@/lib/race-abort";

// The GitHub token reaches git as an HTTP header, through the environment of
// the one network command. A remote URL never holds it: a URL is part of the
// process arguments, which every process on the host can read, and git stores
// the remote URL in `.git/config`, which the audit engines read.
const TOKEN_HEADER_CONFIG_KEY = "http.https://github.com/.extraheader";
const TOKEN_BASIC_USER = "x-access-token";
// No credential helper runs for a network command. The token is a header, so
// when GitHub refuses it git asks the helpers of the host config for a login:
// it would send the operator's own GitHub login, then erase it from the store
// when GitHub refuses that login too. An empty helper clears every helper the
// host config names.
export const CREDENTIAL_HELPER_CONFIG_KEY = "credential.helper";
export const TOKEN_ENV_NAMES = [
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_KEY_0",
  "GIT_CONFIG_VALUE_0",
  "GIT_CONFIG_KEY_1",
  "GIT_CONFIG_VALUE_1",
  "GIT_TERMINAL_PROMPT",
] as const;

// The names simple-git guards: every `GIT_*` variable, plus the ones below
// that make git start another program. simple-git drops a guarded variable it
// inherits, and refuses the command when one is handed to `.env()` by name.
const GUARDED_NON_GIT_ENV_NAMES = new Set(["editor", "pager", "prefix", "ssh_askpass", "visual"]);

function isGuardedGitEnvName(name: string): boolean {
  const key = name.trim().toLowerCase();
  return key.startsWith("git_") || GUARDED_NON_GIT_ENV_NAMES.has(key);
}

function tokenEnv(token: string): Record<(typeof TOKEN_ENV_NAMES)[number], string> {
  const basic = Buffer.from(`${TOKEN_BASIC_USER}:${token}`).toString("base64");
  return {
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: TOKEN_HEADER_CONFIG_KEY,
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
    GIT_CONFIG_KEY_1: CREDENTIAL_HELPER_CONFIG_KEY,
    GIT_CONFIG_VALUE_1: "",
    // A refused token fails the command; git never waits for a password.
    GIT_TERMINAL_PROMPT: "0",
  };
}

// Keep the app's credentials out of the Git process and its helpers.
// Only the authenticated transport needs proxy/CA configuration.
const GIT_BASE_ENV = ["PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "XDG_CONFIG_HOME"];
const TRANSPORT_ENV = [
  "HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY",
  "https_proxy", "http_proxy", "all_proxy", "no_proxy",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "CURL_CA_BUNDLE",
];

export function gitEnvironment(token?: string): NodeJS.ProcessEnv {
  const names = token ? [...GIT_BASE_ENV, ...TRANSPORT_ENV] : GIT_BASE_ENV;
  const inherited = Object.fromEntries(
    names.filter(name => !isGuardedGitEnvName(name) && process.env[name] !== undefined)
      .map(name => [name, process.env[name]])
  );
  return { ...inherited, ...(token ? tokenEnv(token) : {}) } as NodeJS.ProcessEnv;
}

type GitOptions = { cwd: string; signal: AbortSignal };

export async function runGitInGroup(
  args: string[],
  options: GitOptions & { token?: string }
): Promise<void> {
  await executeGit(args, options);
}

/** Only local reads return stdout, bounded by spawnCliProcess's byte limit. */
export function readGitInGroup(args: string[], { cwd, signal }: GitOptions): Promise<string> {
  return executeGit(args, { cwd, signal });
}

/**
 * The caller owns the checkout through the last writer, even if git already
 * closed its pipes. Cancellation can abandon output held open outside the
 * group, but cannot skip the wait for the group itself.
 */
async function executeGit(
  args: string[],
  { cwd, token, signal }: GitOptions & { token?: string }
): Promise<string> {
  signal.throwIfAborted();
  const handle = spawnCliProcess("git", args, { cwd, env: gitEnvironment(token), stdin: "" });
  try {
    const output = await raceAbort(handle.output.finally(() => handle.finished), signal);
    signal.throwIfAborted();
    if (output.code !== 0) {
      // An authenticated command can echo an arbitrary part of its credential
      // or Basic header. Only return the known error classes to the caller.
      const detail = output.stderrTail;
      if (/no space left on device/i.test(detail)) throw new Error("No space left on device");
      if (/couldn't find remote ref/i.test(detail)) throw new Error("couldn't find remote ref");
      if (/could not read (?:Username|Password) for '[^']*': terminal prompts disabled|Authentication failed for /.test(detail)) {
        throw new Error("Authentication failed for repository");
      }
      throw new Error(`Git command failed (${output.signal ?? output.code})`);
    }
    return output.stdout;
  } catch (error) {
    if (signal.aborted) handle.terminate("cancel");
    await handle.finished;
    throw error;
  }
}
