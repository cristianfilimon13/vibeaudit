import type { GithubAccessCode } from "@/lib/github/repo-access";

// What the user reads when the GitHub access check refuses a request. The
// routes answer with the code (`error`, or `code` on the re-check's source
// errors); the page turns it into a sentence that says what happened and what
// to do. Pure: the client and the server can import it.
//
// The default wording is for an audit launch or a re-check. Two other places
// word some codes their own way, because no audit starts there:
// - `source`: create a project, or change its source to a GitHub App repository.
//   Its routes also send `repo_not_in_installation`, worded only there;
// - `repo_list`: the repository list of an installation, before any project.

const MESSAGES: Record<GithubAccessCode, string> = {
  github_not_linked:
    "Connect your GitHub account to audit this project. VibeAudit checks your access to the repository first.",
  github_reauth_required: "Your GitHub sign-in expired. Reconnect GitHub, then try again.",
  github_access_lost:
    "GitHub says you or the GitHub App can no longer read this repository. Check the access on GitHub, then try again.",
  github_repo_changed:
    "The repository at this GitHub path is not the one this project was created with. Change source to pick the right one.",
  source_disconnected:
    "The GitHub source of this project is disconnected. Change source, then try again.",
  installation_not_owned:
    "This project used another user's GitHub App installation. Change its source, then try again.",
  installation_suspended:
    "The GitHub App installation is suspended. Unsuspend it on GitHub, then try again.",
  github_unavailable:
    "Couldn't reach GitHub to check your access, so nothing started. Try again in a moment.",
};

const SOURCE_MESSAGES: Partial<Record<GithubAccessCode, string>> = {
  installation_not_owned:
    "This GitHub App installation was removed or belongs to another user. Pick one of your own installations, then try again.",
  github_unavailable:
    "Couldn't reach GitHub to check your access to this repository, so nothing was saved. Try again in a moment.",
};

// Codes that only the create and Change source routes send. They are not
// access-check codes: the routes answer `repo_not_in_installation` when the
// check on the picked repository gives `github_access_lost` or
// `github_repo_changed`.
type SourceOnlyCode = "repo_not_in_installation";

const SOURCE_ONLY_MESSAGES: Record<SourceOnlyCode, string> = {
  repo_not_in_installation:
    "GitHub didn't confirm this repository for you: your GitHub account or the GitHub App can't read it, or the path points to another repository. Pick it again from the list. If it isn't there, check its access on GitHub.",
};

const REPO_LIST_MESSAGES: Partial<Record<GithubAccessCode, string>> = {
  github_not_linked:
    "Connect your GitHub account to see this installation's repositories. The list shows only the repositories you can read on GitHub.",
  github_reauth_required:
    "Your GitHub sign-in expired. Reconnect GitHub to load this installation's repositories.",
  github_unavailable: "Couldn't reach GitHub to load the repositories. Try again in a moment.",
  github_access_lost:
    "Your GitHub account can no longer list this installation's repositories. On GitHub, check that you still belong to its organization and, if the organization uses SAML single sign-on, that your session is active. Then try again.",
};

// With the GitHub App off, the instance registers no GitHub sign-in, so a
// Connect or Reconnect would land on the login form. The codes a sign-in would
// fix get this message instead, and no action.
const APP_OFF_MESSAGE =
  "The GitHub App is off on this instance, so VibeAudit can't check your GitHub access. Ask your admin to turn it back on, or change source to a token or a folder.";

export type GithubAccessErrorContext = "audit" | "source" | "repo_list";

export type GithubAccessErrorOptions = {
  /** Where the refusal shows. Default: an audit launch or a re-check. */
  context?: GithubAccessErrorContext;
  /** False when the instance has no GitHub App, so no GitHub sign-in exists. Default: true. */
  githubAppEnabled?: boolean;
};

export type GithubAccessErrorAction = "Connect GitHub" | "Reconnect GitHub";

const ACTIONS: Partial<Record<GithubAccessCode, GithubAccessErrorAction>> = {
  github_not_linked: "Connect GitHub",
  github_reauth_required: "Reconnect GitHub",
};

function isGithubAccessCode(code: string | null | undefined): code is GithubAccessCode {
  return typeof code === "string" && Object.hasOwn(MESSAGES, code);
}

function isSourceOnlyCode(code: string | null | undefined): code is SourceOnlyCode {
  return typeof code === "string" && Object.hasOwn(SOURCE_ONLY_MESSAGES, code);
}

function contextMessages(
  context: GithubAccessErrorContext | undefined
): Partial<Record<GithubAccessCode, string>> {
  if (context === "source") return SOURCE_MESSAGES;
  if (context === "repo_list") return REPO_LIST_MESSAGES;
  return {};
}

function needsAbsentSignIn(code: GithubAccessCode, options: GithubAccessErrorOptions): boolean {
  return options.githubAppEnabled === false && ACTIONS[code] !== undefined;
}

/** Shared refusals from routes that gate access to the project checkout. */
export function githubAccessErrorMessage(
  code: string | null | undefined,
  options: GithubAccessErrorOptions = {}
): string | null {
  if (code === "audit_in_progress") return "This project is busy. Try again when the current task finishes.";
  if (options.context === "source" && isSourceOnlyCode(code)) return SOURCE_ONLY_MESSAGES[code];
  if (!isGithubAccessCode(code)) return null;
  if (needsAbsentSignIn(code, options)) return APP_OFF_MESSAGE;
  return contextMessages(options.context)[code] ?? MESSAGES[code];
}

/** The label of the GitHub sign-in that fixes the refusal, or null when a sign-in fixes nothing. */
export function githubAccessErrorAction(
  code: string | null | undefined,
  options: GithubAccessErrorOptions = {}
): GithubAccessErrorAction | null {
  if (!isGithubAccessCode(code)) return null;
  if (needsAbsentSignIn(code, options)) return null;
  return ACTIONS[code] ?? null;
}
