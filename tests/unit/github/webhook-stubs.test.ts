import { describe, it, expect, vi, beforeEach } from "vitest";
import { createHmac } from "crypto";

// push / pull_request webhook events are acknowledged with a 200
// no-op BEFORE any WebhookDelivery row is written, so they stop consuming
// idempotency slots. Handled events still reserve a delivery row as before.

const WEBHOOK_SECRET = "test-webhook-secret";

const mocks = vi.hoisted(() => ({
  upsert: vi.fn(async () => ({ processedAt: null })),
  update: vi.fn(async () => ({})),
  handleInstallation: vi.fn(async () => undefined),
  handleInstallationRepositories: vi.fn(async () => undefined),
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/env", () => ({
  validateEnv: () => ({ GITHUB_APP_WEBHOOK_SECRET: WEBHOOK_SECRET }),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    webhookDelivery: { upsert: mocks.upsert, update: mocks.update },
  },
}));
vi.mock("@/lib/github/webhook-handlers", () => ({
  handleInstallation: mocks.handleInstallation,
  handleInstallationRepositories: mocks.handleInstallationRepositories,
}));
vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { POST } from "@/app/api/webhooks/github/route";
import { NextRequest } from "next/server";

function signedRequest(event: string, body: string): NextRequest {
  const signature = `sha256=${createHmac("sha256", WEBHOOK_SECRET)
    .update(body)
    .digest("hex")}`;
  return new NextRequest("http://localhost/api/webhooks/github", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(body, "utf8")),
      "x-hub-signature-256": signature,
      "x-github-delivery": "delivery-123",
      "x-github-event": event,
    },
    body,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("webhook stub events ignored", () => {
  it("acknowledges push with 200 and writes no WebhookDelivery row", async () => {
    const res = await POST(signedRequest("push", JSON.stringify({ ref: "main" })));

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.ignored).toBe(true);
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it("acknowledges pull_request with 200 and writes no WebhookDelivery row", async () => {
    const res = await POST(
      signedRequest("pull_request", JSON.stringify({ action: "opened" }))
    );

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.ignored).toBe(true);
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it("still reserves a delivery row for a handled event (installation)", async () => {
    const res = await POST(
      signedRequest("installation", JSON.stringify({ action: "created" }))
    );

    expect(res.status).toBe(200);
    expect(mocks.upsert).toHaveBeenCalledTimes(1);
    expect(mocks.handleInstallation).toHaveBeenCalledTimes(1);
  });
});
