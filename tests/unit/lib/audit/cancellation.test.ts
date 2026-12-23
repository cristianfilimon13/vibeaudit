import { describe, expect, it } from "vitest";

import { AuditCanceledError, rethrowIfCanceled } from "@/lib/audit/cancellation";

/**
 * A catch that swallows per-unit errors must still let a cancel through. On
 * the CLI engines the cancel arrives as an AuditCanceledError; on the API
 * engines the SDK rejects with its own abort error, so the only trace of the
 * cancel is the aborted signal.
 */
describe("rethrowIfCanceled", () => {
  it("throws the same AuditCanceledError it received", () => {
    const error = new AuditCanceledError();

    let thrown: unknown;
    try {
      rethrowIfCanceled(error);
    } catch (caught) {
      thrown = caught;
    }

    expect(thrown).toBe(error);
  });

  it("throws an AuditCanceledError for any error once the signal is aborted", () => {
    const controller = new AbortController();
    controller.abort();
    // Shape of the SDK's own abort error on the API engines.
    const sdkAbort = Object.assign(new Error("Request was aborted."), {
      name: "APIUserAbortError",
    });

    expect(() => rethrowIfCanceled(sdkAbort, controller.signal)).toThrow(AuditCanceledError);
  });

  it("does nothing for an ordinary error without a signal", () => {
    expect(() => rethrowIfCanceled(new Error("reviewer timed out"))).not.toThrow();
  });

  it("does nothing for an ordinary error while the signal is live", () => {
    const controller = new AbortController();

    expect(() => rethrowIfCanceled(new Error("rate limited"), controller.signal)).not.toThrow();
    expect(() => rethrowIfCanceled(new Error("rate limited"), null)).not.toThrow();
  });
});
