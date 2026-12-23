# ADR-19 — Sentry gets no credentials, no query strings and no request bodies

- **Status:** Accepted
- **Date:** 2026-12-07

## Context

Sentry is a third party. The app has three `Sentry.init` sites: the server, the worker and the browser. None had a filter. An uncaught request error sent the session cookie and the `Authorization` header. URLs went with their query string, so the one-time code and the `state` of the GitHub App manifest flow reached Sentry in request URLs and in the span of the conversion call. The SDK option `dataCollection` has a trap: when the option is an object, every category that the object does not name is on. That includes model prompts, HTTP bodies and SQL values.

## Decision

- One module holds the common init options and the scrub. All three init sites use it. The module has no Node-only import, so the browser bundle can load it.
- Layer 1: `dataCollection` names every category. Cookies, user info, HTTP bodies, query parameters, GraphQL data, model inputs and outputs, and database values are off. Headers use an allow list.
- Layer 2: the app's own `beforeSend`, `beforeSendTransaction` and `beforeSendSpan` hooks. They delete the cookies, the request body and the query string. They keep only the allow-listed headers. They remove the user info, the query and the fragment from every URL field. They mask a path segment that is a credential (`/app-manifests/<code>`).
- The query string is removed from all URLs, not only from a list of sensitive paths.
- When the scrub fails, the event is dropped.

## Consequences

- An event shows the path, the route, the method and `x-request-id`. It does not show filter or pagination values. `x-request-id` finds the request in the app logs.
- A new header reaches Sentry only after someone adds it to the allow list.
- A test compares the resolved `dataCollection` keys with the known list. An SDK upgrade that adds a category fails the test, and someone must set the new category.
- A test asserts on the bytes of the serialized envelope. The guarantee does not depend on which SDK integration obeys which option.
- A new Sentry product (logs, replay, profiling) does not go through these hooks. It needs its own scrub before it is turned on. A source-scan test fails for a `Sentry.init` call without the common options.
- Events sent before this decision stay at Sentry. ADR-17 makes the session cookies in them useless.
- Text fields (messages, exception values) get only the manifest path mask here. The secret scrubber for text plugs into the same hook later.

## Detail

The code: the three init sites `src/instrumentation.ts`, `src/instrumentation-client.ts` and `scripts/worker.ts`.
