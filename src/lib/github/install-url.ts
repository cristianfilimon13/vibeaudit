/**
 * The GitHub page that installs the App on an account. GitHub sends the
 * `state` value back to our callback, which redirects to it, so `returnTo`
 * is the in-app path the user lands on after the install.
 */
export function buildInstallUrl(githubAppSlug: string, returnTo: string): string {
  const url = new URL(
    `https://github.com/apps/${encodeURIComponent(githubAppSlug)}/installations/new`
  );
  url.searchParams.set("state", returnTo);
  return url.toString();
}
