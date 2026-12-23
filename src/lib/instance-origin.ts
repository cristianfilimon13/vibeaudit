// The origin (scheme, host, port) the instance is served from. The proxy
// compares a request's Origin header with it on every request, so this module
// stays pure: no env validation, no server imports. env.ts takes its
// NEXT_PUBLIC_APP_URL default from here.

export const DEFAULT_APP_URL = "http://localhost:3135";

// `appUrl` is AUTH_URL, else NEXT_PUBLIC_APP_URL. An empty or unset value
// falls back to the env default. Null when the value is not a URL with a host
// (a scheme-less `localhost:3135` parses with an opaque origin): the caller
// then cannot tell which origin is its own.
export function instanceOrigin(appUrl: string | undefined): string | null {
  const url = appUrl || DEFAULT_APP_URL;
  if (!URL.canParse(url)) return null;
  const { origin } = new URL(url);
  return origin === "null" ? null : origin;
}

// The instance origin from the env the server runs with. The lookup goes
// through `env`: Next.js replaces a literal NEXT_PUBLIC_* read on the process
// env with its value at build time, and the Docker builder builds with a
// placeholder URL.
export function runtimeInstanceOrigin(
  env: Record<string, string | undefined> = process.env
): string | null {
  return instanceOrigin(env.AUTH_URL || env.NEXT_PUBLIC_APP_URL);
}
