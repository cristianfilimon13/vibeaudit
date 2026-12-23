import type { GithubAccountState } from "@/lib/github/user-token";

/**
 * The refusals of the GitHub install callback. It sends the user back to
 * `/settings?github=<code>#integrations`, and the GitHub card says what happened.
 */
export const GITHUB_CALLBACK_CODES = [
  "github_not_linked",
  "github_reauth_required",
  "installation_not_visible",
  "installation_owned",
  "github_unavailable",
] as const;

export type GithubCallbackCode = (typeof GITHUB_CALLBACK_CODES)[number];

export interface TokenStatus {
  configured: boolean;
  masked: string | null;
  /**
   * `false` when the read skipped the GitHub check (too many checks in the
   * last minute): the token is saved, and there is no `login` or `scopes`.
   */
  checked?: boolean;
  login?: string;
  scopes?: string[];
  error?: string;
}

export interface GithubInstallationView {
  id: string;
  installationId: string;
  accountLogin: string;
  accountType: string;
  repositories: unknown;
  /** When the repo list was last read from GitHub; null when it never was. */
  repositoriesSyncedAt: string | null;
  createdAt: string;
}

/** The answer of `GET /api/integrations/github/installations`. */
export interface GithubInstallationsResponse {
  installations: GithubInstallationView[];
  /** Whether the user's GitHub account can list installations and repos. */
  githubAccount: GithubAccountState;
  /** Installations the user's GitHub account sees that another user of the instance owns. */
  skippedOwnedByOther: number;
}

export interface PatActions {
  onTest: () => void;
  onRemove: () => void;
  testing: boolean;
  removing: boolean;
}

export interface PatFormState {
  token: string;
  saving: boolean;
  onTokenChange: (token: string) => void;
  onSave: (event: React.FormEvent<HTMLFormElement>) => void;
}
