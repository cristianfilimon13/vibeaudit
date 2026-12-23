// @vitest-environment node
import * as Sentry from "@sentry/nextjs";
import { afterAll, describe, expect, it } from "vitest";

import {
  SENTRY_DATA_COLLECTION,
  SENTRY_HEADER_ALLOWLIST,
  SENTRY_SHARED_OPTIONS,
  scrubEvent,
  scrubSpan,
  scrubText,
  scrubUrl,
} from "@/lib/sentry/options";

type ErrorEvent = Parameters<typeof SENTRY_SHARED_OPTIONS.beforeSend>[0];
type TransactionEvent = Parameters<typeof SENTRY_SHARED_OPTIONS.beforeSendTransaction>[0];
type SpanJson = Parameters<typeof SENTRY_SHARED_OPTIONS.beforeSendSpan>[0];

const CODE = "0123456789abcdef";
const SECRET_URL = `https://user:pass@example.com/app-manifests/${CODE}/conversions?state=xyz#frag`;
const CLEAN_URL = "https://example.com/app-manifests/[redacted]/conversions";

function span(overrides: Partial<SpanJson> = {}): SpanJson {
  return {
    span_id: "span-1",
    trace_id: "trace-1",
    start_timestamp: 1,
    data: {},
    ...overrides,
  };
}

function errorEvent(overrides: Partial<ErrorEvent> = {}): ErrorEvent {
  return { type: undefined, ...overrides };
}

function transactionEvent(overrides: Partial<TransactionEvent> = {}): TransactionEvent {
  return { type: "transaction", ...overrides };
}

// A field the scrub cannot read: listing its keys throws.
function unreadable(): Record<string, string> {
  return new Proxy<Record<string, string>>(
    {},
    {
      ownKeys() {
        throw new Error("unreadable");
      },
    }
  );
}

describe("scrubUrl", () => {
  it("drops the userinfo, the query and the fragment of an absolute URL", () => {
    expect(scrubUrl("https://user:pass@example.com/a/b?code=1&state=2#frag")).toBe(
      "https://example.com/a/b"
    );
  });

  it("drops the query and the fragment of a relative path", () => {
    expect(scrubUrl("/settings/github-app?code=1&state=2")).toBe("/settings/github-app");
    expect(scrubUrl("/projects#section")).toBe("/projects");
  });

  it("scrubs every URL inside a text and keeps the words around them", () => {
    expect(scrubUrl("GET https://u:p@api.example.com/x?y=1 then /next?z=2 done")).toBe(
      "GET https://api.example.com/x then /next done"
    );
  });

  it("keeps a URL without userinfo, query or fragment as it is", () => {
    expect(scrubUrl("http://localhost:3135/projects/demo")).toBe(
      "http://localhost:3135/projects/demo"
    );
    expect(scrubUrl("GET /api/projects")).toBe("GET /api/projects");
  });

  it("keeps an `@` that is not in the userinfo", () => {
    expect(scrubUrl("https://example.com/users/@me")).toBe("https://example.com/users/@me");
  });

  // A request path from any client reaches this function. The patterns must
  // finish in linear time.
  const SIZE = 262_144;
  it.each([
    ["a long run of letters", "a".repeat(SIZE)],
    ["repeated `a://`", "a://".repeat(SIZE / 4)],
    ["repeated `a://`, then `@/`", `${"a://".repeat(SIZE / 4 - 1)}@/`],
    ["a scheme, then a long userinfo with no `@`", `a://${"b".repeat(SIZE)}`],
  ])("scrubs %s in under 1 s", (_name, input) => {
    const started = performance.now();
    scrubUrl(input);
    scrubText(input);
    expect(performance.now() - started).toBeLessThan(1_000);
  }, 5_000);
});

describe("scrubText", () => {
  it("masks the code segment of a manifest path", () => {
    expect(scrubText(`POST https://api.github.com/app-manifests/${CODE}/conversions - 502`)).toBe(
      "POST https://api.github.com/app-manifests/[redacted]/conversions - 502"
    );
    expect(scrubText(`/app-manifests/${CODE}`)).toBe("/app-manifests/[redacted]");
  });

  it("leaves any other text alone, query included", () => {
    expect(scrubText("Unexpected token ? in JSON at /api/runs?limit=5")).toBe(
      "Unexpected token ? in JSON at /api/runs?limit=5"
    );
  });

  it("is idempotent", () => {
    expect(scrubText("/app-manifests/[redacted]/conversions")).toBe(
      "/app-manifests/[redacted]/conversions"
    );
  });
});

describe("scrubEvent", () => {
  it("scrubs retained strings recursively without changing the input", () => {
    const key = "sk-ant-nested123";
    const installationKey = "ghs_installation456";
    const event = errorEvent({
      message: `failed with ${key}`,
      exception: { values: [{ type: "Error", value: installationKey }] },
      extra: { __serialized__: { detail: [key, { nested: installationKey }], count: 2 } },
      contexts: { audit: { detail: { nested: key }, values: [installationKey], active: true } },
      breadcrumbs: [
        { message: key },
        { message: installationKey, data: { detail: [{ nested: key }], count: 2 } },
      ],
    });
    const before = structuredClone(event);

    const scrubbed = scrubEvent(event);

    expect(JSON.stringify(scrubbed)).not.toContain(key);
    expect(JSON.stringify(scrubbed)).not.toContain(installationKey);
    expect(scrubbed.extra?.__serialized__).toEqual({
      detail: ["sk-***REDACTED***", { nested: "ghs_***REDACTED***" }], count: 2,
    });
    expect(scrubbed.contexts?.audit).toEqual({
      detail: { nested: "sk-***REDACTED***" }, values: ["ghs_***REDACTED***"], active: true,
    });
    expect(scrubbed.breadcrumbs?.[0]?.message).toBe("sk-***REDACTED***");
    expect(scrubbed.breadcrumbs?.[1]?.data).toEqual({ detail: [{ nested: "sk-***REDACTED***" }], count: 2 });
    expect(event).toEqual(before);
  });

  it("drops request.cookies, request.data and request.query_string", () => {
    const scrubbed = scrubEvent(
      errorEvent({
        request: {
          method: "POST",
          cookies: { "vibeaudit.session-token": "secret" },
          data: { password: "secret" },
          query_string: "code=1&state=2",
        },
      })
    );

    expect(scrubbed.request).toEqual({ method: "POST" });
  });

  it("keeps only the allowlisted request headers, whatever the case of the name", () => {
    const scrubbed = scrubEvent(
      errorEvent({
        request: {
          headers: {
            Accept: "application/json",
            "content-type": "application/json",
            "content-length": "12",
            host: "localhost:3135",
            origin: "http://localhost:3135",
            "Sec-Fetch-Site": "same-origin",
            "sec-fetch-mode": "cors",
            "sec-fetch-dest": "empty",
            "User-Agent": "Mozilla/5.0",
            "x-request-id": "req-1",
            Authorization: "Bearer secret",
            cookie: "vibeaudit.session-token=secret",
            "x-proxy-proof": "secret",
            "x-forwarded-for": "10.0.0.1",
          },
        },
      })
    );

    expect(scrubbed.request?.headers).toEqual({
      Accept: "application/json",
      "content-type": "application/json",
      "content-length": "12",
      host: "localhost:3135",
      origin: "http://localhost:3135",
      "Sec-Fetch-Site": "same-origin",
      "sec-fetch-mode": "cors",
      "sec-fetch-dest": "empty",
      "User-Agent": "Mozilla/5.0",
      "x-request-id": "req-1",
    });
  });

  it("drops the userinfo, the query and the fragment of every URL field", () => {
    const scrubbed = scrubEvent(
      transactionEvent({
        transaction: `GET /settings/github-app?code=${CODE}&state=xyz`,
        request: {
          url: SECRET_URL,
          headers: { Referer: SECRET_URL },
        },
        contexts: {
          nextjs: { request_path: `/settings/github-app?code=${CODE}`, route_type: "render" },
          trace: {
            trace_id: "trace-1",
            span_id: "span-1",
            data: {
              "http.target": `/settings/github-app?code=${CODE}`,
              "http.url": SECRET_URL,
              "url.full": SECRET_URL,
              "url.path": `/app-manifests/${CODE}/conversions`,
              url: SECRET_URL,
              "http.route": "/settings/github-app",
            },
          },
        },
        spans: [
          span({
            description: `POST ${SECRET_URL}`,
            data: {
              "http.target": `/app-manifests/${CODE}/conversions?state=xyz`,
              "http.url": SECRET_URL,
              "url.full": SECRET_URL,
              "url.path": `/app-manifests/${CODE}/conversions`,
              url: SECRET_URL,
            },
          }),
        ],
        breadcrumbs: [
          { category: "fetch", data: { method: "POST", url: SECRET_URL, status_code: 502 } },
          { category: "navigation", data: { from: `/a?code=${CODE}`, to: "/b?state=xyz#frag" } },
        ],
      })
    );

    expect(scrubbed.transaction).toBe("GET /settings/github-app");
    expect(scrubbed.request).toEqual({ url: CLEAN_URL, headers: { Referer: CLEAN_URL } });
    expect(scrubbed.contexts?.nextjs).toEqual({
      request_path: "/settings/github-app",
      route_type: "render",
    });
    expect(scrubbed.contexts?.trace?.data).toEqual({
      "http.target": "/settings/github-app",
      "http.url": CLEAN_URL,
      "url.full": CLEAN_URL,
      "url.path": "/app-manifests/[redacted]/conversions",
      url: CLEAN_URL,
      "http.route": "/settings/github-app",
    });
    expect(scrubbed.spans?.[0]?.description).toBe(`POST ${CLEAN_URL}`);
    expect(scrubbed.spans?.[0]?.data).toEqual({
      "http.target": "/app-manifests/[redacted]/conversions",
      "http.url": CLEAN_URL,
      "url.full": CLEAN_URL,
      "url.path": "/app-manifests/[redacted]/conversions",
      url: CLEAN_URL,
    });
    expect(scrubbed.breadcrumbs).toEqual([
      { category: "fetch", data: { method: "POST", url: CLEAN_URL, status_code: 502 } },
      { category: "navigation", data: { from: "/a", to: "/b" } },
    ]);
  });

  it("drops the keys that hold only the query or the fragment", () => {
    const scrubbed = scrubEvent(
      transactionEvent({
        contexts: {
          trace: {
            trace_id: "trace-1",
            span_id: "span-1",
            data: {
              "url.query": "?code=1",
              "http.query": "code=1",
              "url.fragment": "token=1",
              "http.fragment": "#token=1",
              "http.method": "GET",
            },
          },
        },
        spans: [
          span({
            data: {
              "url.query": "?state=2",
              "http.query": "state=2",
              "url.fragment": "state=2",
              "http.fragment": "#state=2",
            },
          }),
        ],
        breadcrumbs: [
          {
            category: "fetch",
            data: {
              method: "GET",
              url: "/api/x",
              "http.query": "?code=3",
              "http.fragment": "#code=3",
            },
          },
        ],
      })
    );

    expect(scrubbed.contexts?.trace?.data).toEqual({ "http.method": "GET" });
    expect(scrubbed.spans?.[0]?.data).toEqual({});
    expect(scrubbed.breadcrumbs).toEqual([
      { category: "fetch", data: { method: "GET", url: "/api/x" } },
    ]);
  });

  // The scrub reads a URL only from a text. Any other value in a URL key is
  // dropped, as a referer header that is not a text is.
  it("drops a URL key whose value is not a text", () => {
    const scrubbed = scrubEvent(
      transactionEvent({
        contexts: {
          trace: {
            trace_id: "trace-1",
            span_id: "span-1",
            data: { "url.full": [SECRET_URL], "http.method": "GET" },
          },
        },
        spans: [
          span({
            data: {
              "http.url": [SECRET_URL],
              "http.request.header.referer": [SECRET_URL],
              "http.status_code": 200,
            },
          }),
        ],
        breadcrumbs: [
          {
            category: "navigation",
            data: { from: [SECRET_URL], to: { href: SECRET_URL }, url: "/api/x" },
          },
        ],
      })
    );

    expect(scrubbed.contexts?.trace?.data).toEqual({ "http.method": "GET" });
    expect(scrubbed.spans?.[0]?.data).toEqual({ "http.status_code": 200 });
    expect(scrubbed.breadcrumbs).toEqual([{ category: "navigation", data: { url: "/api/x" } }]);
  });

  it("masks the manifest code in the message and in the exception values", () => {
    const scrubbed = scrubEvent(
      errorEvent({
        message: `Conversion failed for /app-manifests/${CODE}/conversions`,
        exception: {
          values: [
            { type: "HttpError", value: `POST /app-manifests/${CODE}/conversions - 502` },
            { type: "Error" },
          ],
        },
      })
    );

    expect(scrubbed.message).toBe("Conversion failed for /app-manifests/[redacted]/conversions");
    expect(scrubbed.exception?.values).toEqual([
      { type: "HttpError", value: "POST /app-manifests/[redacted]/conversions - 502" },
      { type: "Error" },
    ]);
  });

  it("keeps only the allowlisted headers among the span attributes", () => {
    const scrubbed = scrubEvent(
      transactionEvent({
        contexts: {
          trace: {
            trace_id: "trace-1",
            span_id: "span-1",
            data: {
              "http.request.header.referer": SECRET_URL,
              "http.request.header.user_agent": "Mozilla/5.0",
              "http.request.header.x_request_id": "req-1",
              "http.request.header.authorization": "Bearer secret",
              "http.request.header.cookie.theme": "secret",
              "http.response.header.set_cookie": "secret",
              "http.response.header.content-type": "text/html",
            },
          },
        },
      })
    );

    expect(scrubbed.contexts?.trace?.data).toEqual({
      "http.request.header.referer": CLEAN_URL,
      "http.request.header.user_agent": "Mozilla/5.0",
      "http.request.header.x_request_id": "req-1",
      "http.response.header.content-type": "text/html",
    });
  });

  it("scrubs the copy of the transaction name the envelope header carries", () => {
    const scrubbed = scrubEvent(
      transactionEvent({
        sdkProcessingMetadata: {
          dynamicSamplingContext: {
            trace_id: "trace-1",
            transaction: `GET /settings/github-app?code=${CODE}`,
          },
        },
      })
    );

    expect(scrubbed.sdkProcessingMetadata?.dynamicSamplingContext).toEqual({
      trace_id: "trace-1",
      transaction: "GET /settings/github-app",
    });
  });

  it("returns a copy and leaves the event passed in as it was", () => {
    const event = errorEvent({
      request: { url: SECRET_URL, cookies: { a: "b" }, headers: { Authorization: "secret" } },
    });
    const before = structuredClone(event);

    scrubEvent(event);

    expect(event).toEqual(before);
  });
});

describe("scrubSpan", () => {
  it("scrubs the description and the data of a span", () => {
    const scrubbed = scrubSpan(
      span({ description: `POST ${SECRET_URL}`, data: { url: SECRET_URL, "url.query": "?a=1" } })
    );

    expect(scrubbed.description).toBe(`POST ${CLEAN_URL}`);
    expect(scrubbed.data).toEqual({ url: CLEAN_URL });
  });
});

describe("the hooks", () => {
  const { beforeSend, beforeSendTransaction, beforeSendSpan } = SENTRY_SHARED_OPTIONS;

  it("scrub the events they get", () => {
    expect(beforeSend(errorEvent({ request: { url: SECRET_URL } }))?.request?.url).toBe(CLEAN_URL);
    expect(
      beforeSendTransaction(transactionEvent({ transaction: `GET /x?code=${CODE}` }))?.transaction
    ).toBe("GET /x");
    expect(beforeSendSpan(span({ description: `GET ${SECRET_URL}` })).description).toBe(
      `GET ${CLEAN_URL}`
    );
  });

  it("drop an event the scrub throws on", () => {
    expect(beforeSend(errorEvent({ request: { headers: unreadable() } }))).toBeNull();
    expect(
      beforeSendTransaction(transactionEvent({ request: { headers: unreadable() } }))
    ).toBeNull();
    expect(beforeSend(errorEvent({ extra: { detail: unreadable() } }))).toBeNull();
    expect(beforeSend(errorEvent({ contexts: { audit: { detail: unreadable() } } }))).toBeNull();
    expect(beforeSend(errorEvent({ breadcrumbs: [{ data: { detail: unreadable() } }] }))).toBeNull();
  });

  it("send a span the scrub throws on without its description and its data", () => {
    const data = new Proxy<SpanJson["data"]>(
      { url: SECRET_URL },
      {
        ownKeys() {
          throw new Error("unreadable");
        },
      }
    );

    const sent = beforeSendSpan(span({ description: `GET ${SECRET_URL}`, data, op: "http.client" }));

    expect(sent).toEqual({
      span_id: "span-1",
      trace_id: "trace-1",
      start_timestamp: 1,
      op: "http.client",
      data: {},
    });
    expect("description" in sent).toBe(false);
  });
});

describe("dataCollection", () => {
  it("explicitly disables local variables in the shared init options", () => {
    expect(SENTRY_SHARED_OPTIONS).toHaveProperty("includeLocalVariables", false);
  });

  afterAll(async () => {
    await Sentry.close(2_000);
  });

  it("allows only the listed headers", () => {
    expect([...SENTRY_HEADER_ALLOWLIST]).toEqual([
      "accept",
      "content-type",
      "content-length",
      "host",
      "origin",
      "referer",
      "sec-fetch-site",
      "sec-fetch-mode",
      "sec-fetch-dest",
      "user-agent",
      "x-request-id",
    ]);
  });

  it("writes every category out", () => {
    const headers = { allow: [...SENTRY_HEADER_ALLOWLIST] };

    expect(SENTRY_DATA_COLLECTION).toEqual({
      userInfo: false,
      cookies: false,
      httpHeaders: { request: headers, response: headers },
      httpBodies: [],
      urlQueryParams: false,
      graphQL: { document: false, variables: false },
      genAI: { inputs: false, outputs: false },
      databaseQueryData: false,
      stackFrameVariables: false,
      frameContextLines: 7,
    });
  });

  // An object with even one key resolves every missing category to the SDK
  // defaults, where everything is on. A category added by an SDK upgrade shows
  // up here as a key the object does not write out.
  it("is exactly what the SDK resolves", () => {
    const client = Sentry.init({
      dsn: "https://public@example.invalid/1",
      transport: () => ({ send: async () => ({ statusCode: 200 }), flush: async () => true }),
      ...SENTRY_SHARED_OPTIONS,
    });

    expect(client).toBeDefined();
    expect(client?.getDataCollectionOptions()).toEqual(SENTRY_DATA_COLLECTION);
  });
});
