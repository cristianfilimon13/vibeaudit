// @vitest-environment node
import { Octokit } from "@octokit/rest";
import type { Envelope, Transport } from "@sentry/core";
import { serializeEnvelope } from "@sentry/core";
import * as Sentry from "@sentry/nextjs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { SENTRY_SHARED_OPTIONS } from "@/lib/sentry/options";

// Runs the real server SDK pipeline (the same `init` as src/instrumentation.ts
// and scripts/worker.ts) and reads the envelope as it would go on the wire.
// The DSN is fake and the transport only serializes: nothing leaves the
// machine.
//
// Every marker is random, so its text is never in this file: the context
// lines of a stack frame cannot put it in the envelope by accident.

const FAKE_DSN = "https://public@example.invalid/1";

function marker(label: string): string {
  return `${label}-${crypto.randomUUID()}`;
}

const COOKIE_VALUE = marker("cookie");
const AUTHORIZATION_VALUE = marker("authorization");
const UNKNOWN_HEADER_VALUE = marker("proxy-credential");
const QUERY_VALUE = marker("query");
const MANIFEST_CODE = marker("manifest-code");
const MANIFEST_STATE = marker("manifest-state");
const ERROR_KEY = `sk-ant-${crypto.randomUUID().replaceAll("-", "")}`;
const INSTALLATION_KEY = `ghs_${crypto.randomUUID().replaceAll("-", "")}`;

const MARKERS = {
  cookie: COOKIE_VALUE,
  authorization: AUTHORIZATION_VALUE,
  unknownHeader: UNKNOWN_HEADER_VALUE,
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

async function flushedBody(): Promise<string> {
  await Sentry.flush(2_000);
  return sent.join("\n");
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

// The URL Octokit builds for the manifest conversion, without a request.
const conversionUrl = new Octokit().apps.createFromManifest.endpoint({ code: MANIFEST_CODE }).url;
const settingsPath = `/settings/github-app?code=${MANIFEST_CODE}&state=${MANIFEST_STATE}`;

const requestHeaders = {
  cookie: `vibeaudit.session-token=${COOKIE_VALUE}; theme=${COOKIE_VALUE}`,
  authorization: `Bearer ${AUTHORIZATION_VALUE}`,
  // A credential header the SDK does not know by name: only the allowlist
  // keeps it out.
  "x-proxy-proof": UNKNOWN_HEADER_VALUE,
  referer: `http://localhost:3135${settingsPath}`,
  host: "localhost:3135",
  "user-agent": "vitest",
  "x-request-id": "request-id-kept",
};

beforeAll(() => {
  Sentry.init({
    dsn: FAKE_DSN,
    // Production samples 10% of traces; the test samples all of them so the
    // transaction case is deterministic. Sampling is not what this tests.
    tracesSampleRate: 1,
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

describe("the Sentry envelope on the server and in the worker", () => {
  it("scrubs secret copies from an Error through the SDK", async () => {
    Sentry.captureException(new Error(`Request failed with ${ERROR_KEY} and ${INSTALLATION_KEY}`));

    const body = await flushedBody();

    expect(eventPayload(body).exception.values[0].value)
      .toBe("Request failed with sk-***REDACTED*** and ghs_***REDACTED***");
    expect(markersIn(body)).toEqual([]);
  });

  it("scrubs a rejected object's nested serialized values through the SDK", async () => {
    Sentry.captureException({ detail: { nested: ERROR_KEY }, values: [INSTALLATION_KEY] });

    const body = await flushedBody();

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

  it("scrubs Prisma arguments on the worker's unhandled-rejection capture path", async () => {
    const reason = new Error(`Invalid prisma.project.create() invocation:\nArguments: { credential: "${ERROR_KEY}", installation: "${INSTALLATION_KEY}" }`);
    reason.name = "PrismaClientKnownRequestError";
    // The running worker logs the rejection and passes the original reason
    // directly to captureException. Avoid installing a process-wide handler.
    const onUnhandledRejection = (err: unknown) => Sentry.captureException(err);
    onUnhandledRejection(reason);

    const body = await flushedBody();

    expect(body).toContain("PrismaClientKnownRequestError");
    expect(body).toContain("sk-***REDACTED***");
    expect(body).toContain("ghs_***REDACTED***");
    expect(markersIn(body)).toEqual([]);
  });

  it("scrubs breadcrumb messages and nested data through the SDK", async () => {
    Sentry.withIsolationScope(() => {
      Sentry.addBreadcrumb({
        category: "audit",
        message: `Call failed with ${ERROR_KEY}`,
        data: { detail: { nested: INSTALLATION_KEY }, values: [ERROR_KEY] },
      });
      Sentry.captureException(new Error("Audit failed after breadcrumb"));
    });

    const body = await flushedBody();

    expect(body).toContain("Call failed with sk-***REDACTED***");
    expect(body).toContain('"nested":"ghs_***REDACTED***"');
    expect(markersIn(body)).toEqual([]);
  });

  it("(a) a server request error leaves without cookie, Authorization or query", async () => {
    Sentry.captureRequestError(
      new Error("Request handler failed"),
      {
        path: `/api/projects?limit=20&search=${QUERY_VALUE}`,
        method: "POST",
        headers: requestHeaders,
      },
      { routerKind: "App Router", routePath: "/api/projects", routeType: "route" }
    );

    const body = await flushedBody();

    expect(body).toContain("Request handler failed");
    expect(markersIn(body)).toEqual([]);
    // The allowlisted headers still leave: they link the event to the logs.
    expect(body).toContain("request-id-kept");
  });

  it("(b) the manifest page transaction leaves without code, state or query", async () => {
    Sentry.withIsolationScope((scope) => {
      scope.setSDKProcessingMetadata({
        normalizedRequest: {
          url: `http://localhost:3135${settingsPath}`,
          method: "GET",
          query_string: `code=${MANIFEST_CODE}&state=${MANIFEST_STATE}`,
          headers: requestHeaders,
        },
      });
      Sentry.startSpan(
        {
          name: `GET ${settingsPath}`,
          op: "http.server",
          forceTransaction: true,
          attributes: {
            "http.method": "GET",
            "http.target": settingsPath,
            "url.full": `http://localhost:3135${settingsPath}`,
            "url.query": `?code=${MANIFEST_CODE}&state=${MANIFEST_STATE}`,
          },
        },
        () => {
          Sentry.startSpan(
            {
              name: `POST ${conversionUrl}`,
              op: "http.client",
              attributes: {
                "http.method": "POST",
                "http.url": conversionUrl,
                "url.full": conversionUrl,
                "url.path": new URL(conversionUrl).pathname,
                url: conversionUrl,
              },
            },
            () => undefined
          );
        }
      );
    });

    const body = await flushedBody();

    expect(body).toContain('"type":"transaction"');
    expect(markersIn(body)).toEqual([]);
    expect(body).toContain("/app-manifests/[redacted]/conversions");
  });

  it("(c) a worker event leaves without the query or the manifest code", async () => {
    Sentry.withIsolationScope(() => {
      Sentry.addBreadcrumb({
        category: "http",
        type: "http",
        data: { method: "POST", url: `${conversionUrl}?token=${QUERY_VALUE}`, status_code: 502 },
      });
      Sentry.addBreadcrumb({
        category: "navigation",
        data: { from: settingsPath, to: `/projects?q=${QUERY_VALUE}` },
      });
      Sentry.captureException(new Error(`GitHub conversion failed: POST ${conversionUrl}`));
    });

    const body = await flushedBody();

    expect(body).toContain("GitHub conversion failed");
    expect(markersIn(body)).toEqual([]);
    expect(body).toContain("/app-manifests/[redacted]/conversions");
  });
});
