// How long a session cookie trusts the claims it carries. Past this window the
// `jwt` callback reads the user row again: a removed right or a changed
// credential works for at most this long in a cookie already issued.
export const SESSION_REVALIDATE_MS = 5 * 60_000;
