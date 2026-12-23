import { permanentRedirect } from "next/navigation";

// The Anthropic key and GitHub cards live in the Integrations tab of
// /settings, so old bookmarks and the links in emails already sent land there.
// The page sits outside the (dashboard) group on purpose: its 308 runs before
// the layout checks the session. With an invalid session cookie, the layout
// then sends /settings#integrations to the login page, the browser keeps the
// fragment, and the sign-in lands on the tab. Without a cookie, the proxy
// sends the visitor to the login page first, with this path as callbackUrl.
export default function LegacyApiKeysRedirect() {
  permanentRedirect("/settings#integrations");
}
