// Where the login form sends the user after sign-in.
//
// The server never sees the URL fragment. The proxy sends a visitor without a
// session cookie to `/auth/login?callbackUrl=<pathname+search>`, and the
// (dashboard) layout sends an invalid cookie to `/auth/login` with no
// callbackUrl. In both cases the browser keeps the fragment on the login page,
// so the form reads `window.location.hash` and this puts it back. The settings
// page picks its tab from the hash; `#integrations` is the target of the
// "source disconnected" email and of the old `/settings/api-keys` page.
//
// The password path hands the result to `window.location.assign`, which
// follows any URL, `javascript:` included. So a callbackUrl that does not
// resolve to this origin is dropped, as if the query string had none. The
// check parses the URL the way the browser does (`//host`, `/\host`, a tab in
// the path, a leading space), so a string rule cannot miss a form. The parser
// also collapses dot segments, so `/.//host` resolves here to the path
// `//host`, which the browser then reads as another host. The check therefore
// parses the result a second time and keeps it only when it names the same URL.
//
// Pure, with no imports: the login form calls it at the moment of the action.
// The GitHub setup callback checks its `state` with `sameOriginPath` too.
const SETTINGS_PATH = "/settings";
const INTEGRATIONS_HASH = "#integrations";
const DEFAULT_DESTINATION = "/dashboard";

function isSettingsPath(callbackUrl: string): boolean {
  return callbackUrl === SETTINGS_PATH || callbackUrl.startsWith(`${SETTINGS_PATH}?`);
}

// The path, query and fragment of `callbackUrl` when it resolves to `origin`
// and the path resolves to the same URL again; null for a foreign or
// unparsable URL.
export function sameOriginPath(callbackUrl: string, origin: string): string | null {
  if (!URL.canParse(callbackUrl, origin)) return null;
  const url = new URL(callbackUrl, origin);
  if (url.origin !== origin) return null;
  const path = `${url.pathname}${url.search}${url.hash}`;
  if (!URL.canParse(path, origin) || new URL(path, origin).href !== url.href) return null;
  return path;
}

export function loginDestination(
  rawCallbackUrl: string | null,
  hash: string,
  origin: string
): string {
  const callbackUrl = rawCallbackUrl ? sameOriginPath(rawCallbackUrl, origin) : null;

  if (!callbackUrl) {
    return hash === INTEGRATIONS_HASH
      ? `${SETTINGS_PATH}${INTEGRATIONS_HASH}`
      : DEFAULT_DESTINATION;
  }

  if (
    isSettingsPath(callbackUrl) &&
    !callbackUrl.includes("#") &&
    hash !== "" &&
    hash !== "#"
  ) {
    return `${callbackUrl}${hash}`;
  }

  return callbackUrl;
}
