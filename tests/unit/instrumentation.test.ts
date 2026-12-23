// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The Next.js server spawns the audit CLIs from API routes, each in its own
 * process group. `register()` installs the signal hook that kills them on
 * Ctrl+C or a closed terminal, in the Node.js runtime only.
 */

const killCliGroupsOnSignals = vi.hoisted(() => vi.fn());
const sentryInit = vi.hoisted(() => vi.fn());

vi.mock("@/lib/audit/cli-process", () => ({ killCliGroupsOnSignals }));
vi.mock("@sentry/nextjs", () => ({ init: sentryInit, captureRequestError: vi.fn() }));

import { register } from "@/instrumentation";
import { SENTRY_DATA_COLLECTION, SENTRY_SHARED_OPTIONS } from "@/lib/sentry/options";

describe("register", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("SENTRY_DSN", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("installs the CLI signal hook in the Node.js runtime", async () => {
    vi.stubEnv("NEXT_RUNTIME", "nodejs");

    await register();

    expect(killCliGroupsOnSignals).toHaveBeenCalledTimes(1);
  });

  it("installs nothing in the edge runtime, which spawns no process", async () => {
    vi.stubEnv("NEXT_RUNTIME", "edge");

    await register();

    expect(killCliGroupsOnSignals).not.toHaveBeenCalled();
  });

  it("starts Sentry with the shared options when SENTRY_DSN is set", async () => {
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    vi.stubEnv("SENTRY_DSN", "https://public@example.invalid/1");

    await register();

    expect(sentryInit).toHaveBeenCalledTimes(1);
    const options = sentryInit.mock.calls[0]?.[0];
    expect(options).toMatchObject({
      dsn: "https://public@example.invalid/1",
      tracesSampleRate: 0.1,
    });
    expect(options.dataCollection).toEqual(SENTRY_DATA_COLLECTION);
    expect(options.beforeSend).toBe(SENTRY_SHARED_OPTIONS.beforeSend);
    expect(options.beforeSendTransaction).toBe(SENTRY_SHARED_OPTIONS.beforeSendTransaction);
    expect(options.beforeSendSpan).toBe(SENTRY_SHARED_OPTIONS.beforeSendSpan);
  });

  it("does not start Sentry without SENTRY_DSN", async () => {
    vi.stubEnv("NEXT_RUNTIME", "nodejs");

    await register();

    expect(sentryInit).not.toHaveBeenCalled();
  });
});
