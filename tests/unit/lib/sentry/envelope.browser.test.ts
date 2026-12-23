import type { Envelope, Transport } from "@sentry/core";
import { serializeEnvelope } from "@sentry/core";
// @sentry/nextjs resolves to its server build under Vitest, in jsdom too: the
// package loads through Node, and its `node` export condition wins. So this
// test runs @sentry/browser, the SDK the client build of @sentry/nextjs wraps
// (through @sentry/react), with the same options as src/instrumentation-client.ts.
import * as Sentry from "@sentry/browser";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { SENTRY_SHARED_OPTIONS } from "@/lib/sentry/options";

// The DSN is fake and the transport only serializes: nothing leaves the
// machine. Every marker is random, so its text is never in this file.

const FAKE_DSN = "https://public@example.invalid/1";

function marker(label: string): string {
  return `${label}-${crypto.randomUUID()}`;
}

const COOKIE_VALUE = marker("cookie");
const AUTHORIZATION_VALUE = marker("authorization");
const QUERY_VALUE = marker("query");
const MANIFEST_CODE = marker("manifest-code");
const MANIFEST_STATE = marker("manifest-state");
const ERROR_KEY = `sk-ant-${crypto.randomUUID().replaceAll("-", "")}`;
const INSTALLATION_KEY = `ghs_${crypto.randomUUID().replaceAll("-", "")}`;

const MARKERS = {
  cookie: COOKIE_VALUE,
  authorization: AUTHORIZATION_VALUE,
  query: QUERY_VALUE,
  manifestCode: MANIFEST_CODE,
  manifestState: MANIFEST_STATE,
  errorKey: ERROR_KEY,
  installationKey: INSTALLATION_KEY,
};

const sent: string[] = [];

function captureTransport(): Transport {
  return {
    send: async (envelope: Envelope) => {
      const body = serializeEnvelope(envelope);
      sent.push(typeof body === "string" ? body : new TextDecoder().decode(body));
      return { statusCode: 200 };
    },
    flush: async () => true,
  };
}

// Read only the event payload, never a breadcrumb or a source context line.
function eventPayload(body: string) {
  const lines = body.split("\n");
  const header = lines.findIndex((line) => JSON.parse(line).type === "event");
  expect(header).toBeGreaterThan(0);
  return JSON.parse(lines[header + 1]);
}

function markersIn(body: string): string[] {
  return Object.entries(MARKERS)
    .filter(([, value]) => body.includes(value))
    .map(([name]) => name);
}

beforeAll(() => {
  Sentry.init({
    dsn: FAKE_DSN,
    tracesSampleRate: 0.1,
    transport: captureTransport,
    ...SENTRY_SHARED_OPTIONS,
  });
});

afterAll(async () => {
  await Sentry.close(2_000);
});

beforeEach(async () => {
  await Sentry.flush(2_000);
  Sentry.getIsolationScope().clearBreadcrumbs();
  sent.length = 0;
});

describe("the Sentry envelope in the browser", () => {
  it("scrubs secret copies from an Error through the SDK", async () => {
    Sentry.captureException(new Error(`Request failed with ${ERROR_KEY} and ${INSTALLATION_KEY}`));
    await Sentry.flush(2_000);
    const body = sent.join("\n");

    expect(eventPayload(body).exception.values[0].value)
      .toBe("Request failed with sk-***REDACTED*** and ghs_***REDACTED***");
    expect(markersIn(body)).toEqual([]);
  });

  it("scrubs a rejected object's nested serialized values through the SDK", async () => {
    Sentry.captureException({ detail: { nested: ERROR_KEY }, values: [INSTALLATION_KEY] });
    await Sentry.flush(2_000);
    const body = sent.join("\n");

    expect(eventPayload(body).extra.__serialized__).toEqual({
      detail: { nested: "sk-***REDACTED***" },
      values: ["ghs_***REDACTED***"],
    });
    expect(markersIn(body)).toEqual([]);
  });

  it("omits credentials used as keys of rejected objects", async () => {
    Sentry.captureException({ [INSTALLATION_KEY]: "private", reason: "kept" });
    await Sentry.flush(2_000);
    const body = sent.join("\n");

    expect(eventPayload(body).extra.__serialized__).toEqual({ reason: "kept" });
    expect(markersIn(body)).toEqual([]);
  });

  it("retains a message with a BigInt argument and scrubs its other parameters", async () => {
    Sentry.captureEvent({ logentry: { message: "Job %s failed with %s", params: [BigInt(123), ERROR_KEY] } });
    await Sentry.flush(2_000);
    const body = sent.join("\n");

    expect(body).not.toBe("");
    expect(eventPayload(body).logentry.params).toEqual(["[BigInt: 123]", "sk-***REDACTED***"]);
    expect(markersIn(body)).toEqual([]);
  });

  it("scrubs the serialized form of message arguments and preserves dates", async () => {
    const when = new Date("2026-12-16T06:00:00.000Z");
    Sentry.captureEvent({
      logentry: {
        message: "Request %s at %s",
        params: [{ toJSON: () => ({ reason: ERROR_KEY }) }, when],
      },
    });
    await Sentry.flush(2_000);
    const body = sent.join("\n");

    expect(eventPayload(body).logentry.params).toEqual([
      { reason: "sk-***REDACTED***" }, when.toISOString(),
    ]);
    expect(markersIn(body)).toEqual([]);
  });

  it("scrubs breadcrumb messages and nested data through the SDK", async () => {
    Sentry.withScope(() => {
      Sentry.addBreadcrumb({
        category: "audit",
        message: `Call failed with ${ERROR_KEY}`,
        data: { detail: { nested: INSTALLATION_KEY }, values: [ERROR_KEY] },
      });
      Sentry.captureException(new Error("Audit failed after breadcrumb"));
    });
    await Sentry.flush(2_000);
    const body = sent.join("\n");

    expect(body).toContain("Call failed with sk-***REDACTED***");
    expect(body).toContain('"nested":"ghs_***REDACTED***"');
    expect(markersIn(body)).toEqual([]);
  });

  it("(d) a browser event leaves without cookie, Authorization, query or manifest code", async () => {
    document.cookie = `theme=${COOKIE_VALUE}`;
    Object.defineProperty(document, "referrer", {
      configurable: true,
      value: `http://localhost:3135/projects?q=${QUERY_VALUE}`,
    });
    // The SDK records this navigation as a breadcrumb, with the query.
    window.history.pushState(
      {},
      "",
      `/settings/github-app?code=${MANIFEST_CODE}&state=${MANIFEST_STATE}#${QUERY_VALUE}`
    );
    Sentry.addBreadcrumb({
      category: "fetch",
      type: "http",
      data: { method: "POST", url: `/api/projects?q=${QUERY_VALUE}`, status_code: 500 },
    });

    Sentry.withScope((scope) => {
      // Stands in for any integration that attaches the request credentials.
      scope.addEventProcessor((event) => ({
        ...event,
        request: {
          ...event.request,
          cookies: { theme: COOKIE_VALUE },
          headers: {
            ...event.request?.headers,
            Cookie: `theme=${COOKIE_VALUE}`,
            Authorization: `Bearer ${AUTHORIZATION_VALUE}`,
          },
        },
      }));
      Sentry.captureException(
        new Error(`Conversion failed at /app-manifests/${MANIFEST_CODE}/conversions`)
      );
    });

    await Sentry.flush(2_000);
    const body = sent.join("\n");

    expect(body).toContain("Conversion failed at /app-manifests/[redacted]/conversions");
    expect(markersIn(body)).toEqual([]);
    // The page URL and the referrer still leave, without their query.
    expect(body).toContain("http://localhost:3135/projects");
    expect(body).toContain("/settings/github-app");
  });
});
