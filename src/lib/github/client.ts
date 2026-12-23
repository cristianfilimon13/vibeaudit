import { Octokit } from "@octokit/rest";
import { log } from "@/lib/logger";
import { credentialPrefixForLog } from "@/lib/crypto/token-encryption";
import { createGithubFetch } from "@/lib/github/fetch-deadline";

export const GITHUB_USER_AGENT = "vibeaudit";

export interface GithubConnectionInfo {
  login: string;
  scopes: string[];
}

// Every request runs on the deadline fetch: a fresh 15 s signal per request,
// page and retry, covering the body too, so a hung GitHub call cannot stall the
// API route or worker. `opts.signal` lets the caller end the calls earlier.
export function createUserOctokit(token: string, opts?: { signal?: AbortSignal }): Octokit {
  return new Octokit({
    auth: token,
    userAgent: GITHUB_USER_AGENT,
    request: { fetch: createGithubFetch({ signal: opts?.signal }) },
  });
}

export async function verifyConnection(pat: string): Promise<GithubConnectionInfo> {
  const octokit = createUserOctokit(pat);
  try {
    const res = await octokit.request("GET /user");
    const rawScopes = res.headers["x-oauth-scopes"];
    const scopes =
      typeof rawScopes === "string" && rawScopes.length > 0
        ? rawScopes.split(",").map((s) => s.trim()).filter(Boolean)
        : [];
    const login = (res.data as { login?: string }).login ?? "";

    log.info("[Github] Connection verified", {
      credentialPrefix: credentialPrefixForLog(pat),
      login,
      scopes,
    });

    return { login, scopes };
  } catch (error) {
    const status = (error as { status?: number })?.status;
    if (status === 401 || status === 403) {
      log.warn("[Github] Token rejected", {
        credentialPrefix: credentialPrefixForLog(pat),
        status,
      });
      throw new Error("GitHub token is invalid or expired");
    }
    log.apiError("Github", "verifyConnection", error, { status });
    throw new Error("Failed to verify GitHub token");
  }
}
