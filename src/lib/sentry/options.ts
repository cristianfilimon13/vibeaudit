/**
 * The options every `Sentry.init` in the repo spreads: the server, the browser
 * and the worker. Sentry is a third party, so it gets no credential and no
 * query string.
 *
 * Two layers:
 *  - `dataCollection` stops the SDK from collecting a category at the source.
 *    Every category is written out: an object with even one key resolves the
 *    missing ones to the SDK defaults, where everything is on.
 *  - The `beforeSend*` hooks scrub the event that is about to leave. They are
 *    the tested guarantee: some integrations do not apply `dataCollection`
 *    (the request headers of an error event, for one).
 *
 * A scrub that throws drops the event (`null`). A span cannot be dropped, so
 * it leaves without its description and its data.
 *
 * Isomorphic: this module goes into the browser bundle too. It imports no Node
 * module and not the logger.
 */
import type { init, NodeOptions } from "@sentry/nextjs";
import { scrubSecretsFromText } from "@/lib/log-scrub";

type SentryInitOptions = NonNullable<Parameters<typeof init>[0]>;
type DataCollection = NonNullable<SentryInitOptions["dataCollection"]>;
type BeforeSend = NonNullable<SentryInitOptions["beforeSend"]>;
type BeforeSendTransaction = NonNullable<SentryInitOptions["beforeSendTransaction"]>;
type ErrorEvent = Parameters<BeforeSend>[0];
type TransactionEvent = Parameters<BeforeSendTransaction>[0];
type SpanJson = Parameters<NonNullable<SentryInitOptions["beforeSendSpan"]>>[0];
type SpanData = SpanJson["data"];
type SentryEvent = ErrorEvent | TransactionEvent;
type EventRequest = NonNullable<SentryEvent["request"]>;
type EventContexts = NonNullable<SentryEvent["contexts"]>;
type Breadcrumb = NonNullable<SentryEvent["breadcrumbs"]>[number];
type ProcessingMetadata = NonNullable<SentryEvent["sdkProcessingMetadata"]>;

/** The request and response headers that may leave, by lowercase name. */
export const SENTRY_HEADER_ALLOWLIST: readonly string[] = Object.freeze([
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

/**
 * Every category the installed SDK knows, written out. A test compares this
 * object with the options the SDK resolves, so a category added by an SDK
 * upgrade fails it instead of leaving switched on.
 */
export const SENTRY_DATA_COLLECTION = {
  userInfo: false,
  cookies: false,
  httpHeaders: {
    request: { allow: [...SENTRY_HEADER_ALLOWLIST] },
    response: { allow: [...SENTRY_HEADER_ALLOWLIST] },
  },
  httpBodies: [],
  urlQueryParams: false,
  graphQL: { document: false, variables: false },
  genAI: { inputs: false, outputs: false },
  databaseQueryData: false,
  stackFrameVariables: false,
  frameContextLines: 7,
} satisfies Required<Omit<DataCollection, "queryParams">>;

// The scheme is bounded, so a long run of letters is not scanned again from
// every position. The userinfo stops at the first `/`, `?` or `#`, so the
// scans from two `://` never overlap: linear time on any input.
const URL_USERINFO = /([a-z][a-z0-9+.-]{0,31}:\/\/)[^\s/?#]*@/gi;
// From a `?` or a `#` to the end of the URL, which ends at whitespace.
const URL_QUERY_OR_FRAGMENT = /[?#]\S*/g;
const MANIFEST_PATH_SEGMENT = /\/app-manifests\/[^\s/?#]+/gi;

const HEADER_ALLOWLIST = new Set(SENTRY_HEADER_ALLOWLIST);
// A header as a span attribute: `http.request.header.user_agent`. The SDK
// writes the name with `_` for `-`.
const HEADER_ATTRIBUTE = /^http\.(?:request|response)\.header\.(.+)$/;
const HEADER_ATTRIBUTE_ALLOWLIST = new Set(
  SENTRY_HEADER_ALLOWLIST.map((name) => name.replace(/-/g, "_"))
);

const SPAN_URL_KEYS = new Set(["http.target", "http.url", "url.full", "url.path", "url"]);
// The keys that hold only the query or the fragment of a URL.
const SPAN_QUERY_KEYS = new Set(["url.query", "http.query", "url.fragment", "http.fragment"]);
const BREADCRUMB_URL_KEYS = ["url", "from", "to"] as const;
// The SDK's fetch and xhr breadcrumbs carry the query and the fragment of the
// URL in their own keys.
const BREADCRUMB_QUERY_KEYS = ["http.query", "http.fragment"] as const;

/**
 * Drops the userinfo, the query and the fragment of every URL in the value: an
 * absolute URL, a relative path, or a URL inside a text such as a span
 * description (`GET https://…`). Use it only on a field that holds a URL: it
 * cuts any word at its first `?` or `#`.
 */
export function scrubUrl(value: string): string {
  return value.replace(URL_USERINFO, "$1").replace(URL_QUERY_OR_FRAGMENT, "");
}

/** The one place every text that leaves for Sentry passes through. */
export function scrubText(value: string): string {
  return value.replace(MANIFEST_PATH_SEGMENT, "/app-manifests/[redacted]");
}

// Normalize once before walking the wire values. A Date keeps its timestamp,
// and a custom toJSON cannot introduce new strings after the scrub. Skip
// sensitive keys rather than collapsing several of them onto a single mask.
function scrubDeep(value: unknown): unknown {
  // Match the SDK's fallback for BigInt without dropping the whole event.
  const json = JSON.stringify(value, (_key, item: unknown) =>
    typeof item === "bigint" ? `[BigInt: ${item}]` : item
  );
  return JSON.parse(json, (key, nested: unknown) => {
    if (scrubSecretsFromText(scrubText(key)) !== key) return undefined;
    return typeof nested === "string" ? scrubSecretsFromText(scrubText(nested)) : nested;
  });
}

function scrubUrlField(value: string): string {
  return scrubText(scrubUrl(value));
}

function headerAttributeName(key: string): string | undefined {
  const name = HEADER_ATTRIBUTE.exec(key)?.[1];
  return name === undefined ? undefined : name.toLowerCase().replace(/-/g, "_");
}

/**
 * Span data: the keys that hold only the query or the fragment are dropped, a
 * header keeps only the allowlisted names (the same rule as
 * `request.headers`), and every URL (the URL keys and the referer header) goes
 * through `scrubUrl` and `scrubText`. A URL key whose value is not a text is
 * dropped: the scrub reads a URL only from a text.
 */
function scrubSpanData(data: SpanData): SpanData {
  const scrubbed: SpanData = {};
  for (const [key, value] of Object.entries(data)) {
    if (SPAN_QUERY_KEYS.has(key)) continue;
    const header = headerAttributeName(key);
    if (header !== undefined && !HEADER_ATTRIBUTE_ALLOWLIST.has(header)) continue;
    const holdsUrl = SPAN_URL_KEYS.has(key) || header === "referer";
    if (!holdsUrl) scrubbed[key] = value;
    else if (typeof value === "string") scrubbed[key] = scrubUrlField(value);
  }
  return scrubbed;
}

function scrubHeaders(headers: Record<string, string>): Record<string, string> {
  const kept: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const lowerName = name.toLowerCase();
    if (!HEADER_ALLOWLIST.has(lowerName)) continue;
    if (lowerName === "referer") {
      if (typeof value === "string") kept[name] = scrubUrlField(value);
      continue;
    }
    kept[name] = value;
  }
  return kept;
}

function scrubRequest(request: EventRequest): EventRequest {
  const scrubbed: EventRequest = { ...request };
  delete scrubbed.cookies;
  delete scrubbed.data;
  delete scrubbed.query_string;
  if (scrubbed.headers) scrubbed.headers = scrubHeaders(scrubbed.headers);
  if (typeof scrubbed.url === "string") scrubbed.url = scrubUrlField(scrubbed.url);
  return scrubbed;
}

function scrubContexts(contexts: EventContexts): EventContexts {
  const scrubbed: EventContexts = { ...contexts };
  const nextjs = contexts.nextjs;
  if (nextjs && typeof nextjs.request_path === "string") {
    scrubbed.nextjs = { ...nextjs, request_path: scrubUrlField(nextjs.request_path) };
  }
  const trace = contexts.trace;
  if (trace?.data) {
    scrubbed.trace = { ...trace, data: scrubSpanData(trace.data) };
  }
  return scrubbed;
}

/**
 * The envelope header carries a copy of the transaction name (the dynamic
 * sampling context). The SDK reads it from here when it builds the envelope.
 */
function scrubProcessingMetadata(metadata: ProcessingMetadata): ProcessingMetadata {
  const context: unknown = metadata.dynamicSamplingContext;
  if (typeof context !== "object" || context === null) return metadata;
  const transaction = "transaction" in context ? context.transaction : undefined;
  return {
    ...metadata,
    dynamicSamplingContext: scrubDeep({
      ...context,
      ...(typeof transaction === "string" && { transaction: scrubUrlField(transaction) }),
    }) as ProcessingMetadata["dynamicSamplingContext"],
  };
}

function scrubBreadcrumb(breadcrumb: Breadcrumb): Breadcrumb {
  if (!breadcrumb.data) return breadcrumb;
  const data: Record<string, unknown> = { ...breadcrumb.data };
  for (const key of BREADCRUMB_QUERY_KEYS) delete data[key];
  for (const key of BREADCRUMB_URL_KEYS) {
    if (!(key in data)) continue;
    const value = data[key];
    if (typeof value === "string") data[key] = scrubUrlField(value);
    else delete data[key];
  }
  return { ...breadcrumb, data };
}

/**
 * Scrubs one span: its description and the URL keys of its data go through
 * `scrubUrl` and `scrubText`; the keys that hold only the query or the
 * fragment are dropped.
 */
function scrubSpanUrls(span: SpanJson): SpanJson {
  return {
    ...span,
    ...(span.description !== undefined && { description: scrubUrlField(span.description) }),
    data: scrubSpanData(span.data),
  };
}

export function scrubSpan(span: SpanJson): SpanJson {
  return scrubDeep(scrubSpanUrls(span)) as SpanJson;
}

/**
 * Scrubs an error or a transaction event before it leaves. Returns a copy; the
 * event passed in is not changed.
 */
export function scrubEvent<T extends SentryEvent>(event: T): T {
  // Processing metadata holds live SDK scopes and spans, which can be cyclic.
  // Only its dynamic sampling context is serialized into the envelope header.
  const { sdkProcessingMetadata, ...payload } = event;
  const scrubbed = scrubDeep({
    ...payload,
    ...(event.request && { request: scrubRequest(event.request) }),
    ...(event.contexts && { contexts: scrubContexts(event.contexts) }),
    ...(event.transaction !== undefined && { transaction: scrubUrlField(event.transaction) }),
    ...(event.breadcrumbs && { breadcrumbs: event.breadcrumbs.map(scrubBreadcrumb) }),
    ...(event.spans && { spans: event.spans.map(scrubSpanUrls) }),
  }) as T;
  return {
    ...scrubbed,
    ...(sdkProcessingMetadata && {
      sdkProcessingMetadata: scrubProcessingMetadata(sdkProcessingMetadata),
    }),
  };
}

function beforeSend(event: ErrorEvent): ErrorEvent | null {
  try {
    return scrubEvent(event);
  } catch {
    return null;
  }
}

function beforeSendTransaction(event: TransactionEvent): TransactionEvent | null {
  try {
    return scrubEvent(event);
  } catch {
    return null;
  }
}

function beforeSendSpan(span: SpanJson): SpanJson {
  try {
    return scrubSpan(span);
  } catch {
    const stripped: SpanJson = { ...span, data: {} };
    delete stripped.description;
    return stripped;
  }
}

export const SENTRY_SHARED_OPTIONS = {
  includeLocalVariables: false,
  dataCollection: SENTRY_DATA_COLLECTION,
  beforeSend,
  beforeSendTransaction,
  beforeSendSpan,
} satisfies Pick<
  SentryInitOptions,
  "dataCollection" | "beforeSend" | "beforeSendTransaction" | "beforeSendSpan"
> & Pick<NodeOptions, "includeLocalVariables">;
