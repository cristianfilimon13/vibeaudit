# ADR-06 — The API is same-origin only: no CORS headers, no-store responses

- **Status:** Accepted
- **Date:** 2026-12-05

## Context

Only the app's own pages call the API, from the same origin. The config sent `Access-Control-Allow-*` headers for one origin, and it read that origin at build time. The method list had no `PUT`, so a client on another origin could not use the full API. The API responses hold per-user data and had no `Cache-Control` header. A self-hosted instance often runs behind a reverse proxy or a CDN, and without the header that layer decides alone what to store.

## Decision

- The app sends no `Access-Control-*` header. A browser client on another origin is not supported.
- Every `/api/*` response has `Cache-Control: private, no-store`. A file download (an export) sets the header itself too.
- Every response has `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Resource-Policy: same-origin`.

## Consequences

- The headers hold no build-time value. One image works for any instance URL.
- The browser and the proxies store no API response. The app does not use the HTTP cache for API data.
- Webhooks, health checks and other server-to-server callers see no change: CORS and CORP apply only to browsers.
- The app cannot use a popup that talks to its opener across origins. The OAuth and manifest flows use full-page redirects.
- Another site cannot embed a resource of the instance.
- An API for another origin (a browser extension, a separate front end) needs a new decision that supersedes this one, with an explicit origin list and method list.

## Detail

The code: `headers()` in `next.config.ts`.
