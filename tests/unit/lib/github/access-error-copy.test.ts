import { describe, expect, it } from "vitest";

import {
  githubAccessErrorAction,
  githubAccessErrorMessage,
} from "@/lib/github/access-error-copy";
import type { GithubAccessCode } from "@/lib/github/repo-access";

// Every refusal code of the access check. The Record keeps this list complete:
// a new code fails the typecheck until it is listed here.
const CODES: Record<GithubAccessCode, true> = {
  github_not_linked: true,
  github_reauth_required: true,
  github_access_lost: true,
  github_repo_changed: true,
  source_disconnected: true,
  installation_not_owned: true,
  installation_suspended: true,
  github_unavailable: true,
};

describe("githubAccessErrorMessage", () => {
  it.each(Object.keys(CODES))("has a message for %s", (code) => {
    const message = githubAccessErrorMessage(code);

    expect(message).toEqual(expect.any(String));
    expect(message?.trim().length).toBeGreaterThan(0);
  });

  it("gives each code its own message", () => {
    const messages = Object.keys(CODES).map((code) => githubAccessErrorMessage(code));

    expect(new Set(messages).size).toBe(messages.length);
  });

  it("says that nothing started and that the user can try again when GitHub is unavailable", () => {
    const message = githubAccessErrorMessage("github_unavailable");

    expect(message).toMatch(/nothing started/i);
    expect(message).toMatch(/try again/i);
  });

  it("names Change source for a project on another user's installation", () => {
    expect(githubAccessErrorMessage("installation_not_owned")).toMatch(/another user/i);
    expect(githubAccessErrorMessage("installation_not_owned")).toMatch(/change (its )?source/i);
  });

  it.each([
    "recheck_lock_lost",
    "branch_not_found",
    "Validation failed",
    "toString",
    "",
    null,
    undefined,
  ])("returns null for %s", (code) => {
    expect(githubAccessErrorMessage(code)).toBeNull();
  });
});

describe("githubAccessErrorAction", () => {
  it("offers Connect GitHub when no GitHub account is linked", () => {
    expect(githubAccessErrorAction("github_not_linked")).toBe("Connect GitHub");
  });

  it("offers Reconnect GitHub when the GitHub sign-in expired", () => {
    expect(githubAccessErrorAction("github_reauth_required")).toBe("Reconnect GitHub");
  });

  it.each([
    "github_access_lost",
    "github_repo_changed",
    "source_disconnected",
    "installation_not_owned",
    "installation_suspended",
    "github_unavailable",
    "recheck_lock_lost",
    "toString",
    null,
    undefined,
  ])("offers no GitHub action for %s", (code) => {
    expect(githubAccessErrorAction(code)).toBeNull();
  });
});

// The repository list of the new-project wizard and of Change source. No
// project and no audit exist there yet, so the audit wording does not fit.
describe("repo_list context", () => {
  const LIST_CODES = [
    "github_not_linked",
    "github_reauth_required",
    "github_unavailable",
    "github_access_lost",
  ] as const;

  it.each(LIST_CODES)("has its own message for %s", (code) => {
    const message = githubAccessErrorMessage(code, { context: "repo_list" });

    expect(message).toEqual(expect.any(String));
    expect(message).not.toBe(githubAccessErrorMessage(code));
    expect(message).toMatch(/repositor/i);
  });

  it.each(LIST_CODES)("speaks of no audit and of nothing started for %s", (code) => {
    const message = githubAccessErrorMessage(code, { context: "repo_list" });

    expect(message).not.toMatch(/audit/i);
    expect(message).not.toMatch(/nothing started/i);
  });

  it("says the GitHub account can no longer list the installation's repositories, and what to check", () => {
    const message = githubAccessErrorMessage("github_access_lost", { context: "repo_list" });

    expect(message).toMatch(/can no longer list/i);
    expect(message).toMatch(/installation/i);
    expect(message).toMatch(/organization/i);
    expect(message).toMatch(/SAML/);
  });

  it("keeps the sign-in action of the code", () => {
    expect(githubAccessErrorAction("github_not_linked", { context: "repo_list" })).toBe(
      "Connect GitHub"
    );
    expect(githubAccessErrorAction("github_reauth_required", { context: "repo_list" })).toBe(
      "Reconnect GitHub"
    );
    expect(githubAccessErrorAction("github_access_lost", { context: "repo_list" })).toBeNull();
  });

  it("falls back to the audit message for a code it does not word", () => {
    expect(githubAccessErrorMessage("installation_suspended", { context: "repo_list" })).toBe(
      githubAccessErrorMessage("installation_suspended")
    );
  });
});

// Create a project, or change its source to a GitHub App repository.
describe("source context", () => {
  it("says nothing was saved when GitHub is unavailable", () => {
    const message = githubAccessErrorMessage("github_unavailable", { context: "source" });

    expect(message).toMatch(/nothing was saved/i);
    expect(message).toMatch(/try again/i);
    expect(message).not.toMatch(/nothing started/i);
  });

  it("names the installation, not a project, for another user's installation", () => {
    const message = githubAccessErrorMessage("installation_not_owned", { context: "source" });

    expect(message).toMatch(/another user/i);
    expect(message).not.toMatch(/this project/i);
  });

  // The create and Change source routes answer this code when GitHub does not
  // show the picked repository to the user, or shows another one at the path.
  it("explains repo_not_in_installation and says what to do, without a sign-in", () => {
    const message = githubAccessErrorMessage("repo_not_in_installation", { context: "source" });

    expect(message).toMatch(/GitHub App can't read it/);
    expect(message).toMatch(/another repository/);
    expect(message).toMatch(/Pick it again from the list/);
    expect(githubAccessErrorAction("repo_not_in_installation", { context: "source" })).toBeNull();
  });

  it("words repo_not_in_installation only where a source is picked", () => {
    expect(githubAccessErrorMessage("repo_not_in_installation")).toBeNull();
    expect(githubAccessErrorMessage("repo_not_in_installation", { context: "repo_list" })).toBeNull();
  });

  it("keeps the audit message for a code it does not word", () => {
    expect(githubAccessErrorMessage("github_reauth_required", { context: "source" })).toBe(
      githubAccessErrorMessage("github_reauth_required")
    );
  });
});

// With the GitHub App off, the instance registers no GitHub sign-in: a Connect
// or Reconnect would land on the login form.
describe("GitHub App off", () => {
  it.each(["github_not_linked", "github_reauth_required"])(
    "offers no GitHub sign-in for %s",
    (code) => {
      expect(githubAccessErrorAction(code, { githubAppEnabled: false })).toBeNull();
      expect(
        githubAccessErrorAction(code, { githubAppEnabled: false, context: "source" })
      ).toBeNull();
    }
  );

  it.each(["github_not_linked", "github_reauth_required"])(
    "says the App is off and what to do for %s",
    (code) => {
      const message = githubAccessErrorMessage(code, { githubAppEnabled: false });

      expect(message).toMatch(/GitHub App is off/i);
      expect(message).toMatch(/admin/i);
      expect(message).toMatch(/change source/i);
      expect(message).not.toMatch(/(Connect|Reconnect) GitHub/);
    }
  );

  it("keeps the message of a code a sign-in does not fix", () => {
    expect(githubAccessErrorMessage("installation_suspended", { githubAppEnabled: false })).toBe(
      githubAccessErrorMessage("installation_suspended")
    );
  });

  it("keeps the sign-in when the App is on", () => {
    expect(githubAccessErrorAction("github_not_linked", { githubAppEnabled: true })).toBe(
      "Connect GitHub"
    );
  });
});

it("translates contention on the shared checkout without suggesting a GitHub action", () => {
  expect(githubAccessErrorMessage("audit_in_progress")).toMatch(/project.*busy.*try again/i);
  expect(githubAccessErrorAction("audit_in_progress")).toBeNull();
});
