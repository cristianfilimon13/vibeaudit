import { createHmac, timingSafeEqual } from "crypto";
import type { NextRequest } from "next/server";

import {
  badRequest,
  notFound,
  payloadTooLarge,
  serverError,
  success,
  unauthorized,
} from "@/lib/api/helpers";
import { validateEnv } from "@/lib/env";
import {
  handleInstallation,
  handleInstallationRepositories,
} from "@/lib/github/webhook-handlers";
import { log } from "@/lib/logger";
import { prisma } from "@/lib/prisma";

export const runtime = "nodejs";

// Events we acknowledge but do not act on. `push` and
// `pull_request` were subscribed for a push-triggered re-audit feature that does
// not exist yet; their stub handlers consumed delivery slots and WebhookDelivery
// idempotency rows for no benefit. We short-circuit them with a 200 BEFORE the
// WebhookDelivery upsert so they stop accumulating rows. The subscriptions should
// also be removed in the GitHub App settings (see docs/00_reference/API.md).
const IGNORED_EVENTS = new Set(["push", "pull_request"]);

// The largest body the route reads, in bytes. A larger `installation` payload
// gets 413; its repository list arrives with the next sync.
const WEBHOOK_MAX_BODY_BYTES = 5 * 1024 * 1024;

// The declared body length, or null when the header is missing or is not a
// plain decimal number.
function declaredBodyBytes(req: NextRequest): number | null {
  const header = req.headers.get("content-length");
  if (header === null || !/^\d+$/.test(header)) return null;
  return Number(header);
}

function maskSignature(signature: string | null) {
  if (!signature) return "missing";
  return `${signature.slice(0, 16)}...`;
}

function isValidSignature(body: string, signature: string | null, secret: string) {
  if (!signature?.startsWith("sha256=")) return false;

  const expected = `sha256=${createHmac("sha256", secret)
    .update(body)
    .digest("hex")}`;
  const expectedBuffer = Buffer.from(expected, "utf8");
  const actualBuffer = Buffer.from(signature, "utf8");

  return (
    actualBuffer.length === expectedBuffer.length &&
    timingSafeEqual(actualBuffer, expectedBuffer)
  );
}

async function dispatchGithubWebhook(event: string, payload: Record<string, unknown>) {
  if (event === "installation") {
    await handleInstallation(payload);
    return;
  }
  if (event === "installation_repositories") {
    await handleInstallationRepositories(payload);
    return;
  }

  log.info("[GithubWebhook] Unknown event ignored", { event });
}

export async function POST(req: NextRequest) {
  // The App env vars are all-or-nothing: without the secret the instance has
  // no App, so the route does not exist. Nothing is read and nothing is logged.
  const webhookSecret = validateEnv().GITHUB_APP_WEBHOOK_SECRET;
  if (!webhookSecret) {
    return notFound();
  }

  // Refuse an unknown or oversized body before reading it.
  const declaredBytes = declaredBodyBytes(req);
  if (declaredBytes === null || declaredBytes > WEBHOOK_MAX_BODY_BYTES) {
    log.warn("[GithubWebhook] Declared body length refused", {
      contentLength: declaredBytes ?? "missing or invalid",
    });
    return payloadTooLarge();
  }

  const body = await req.text();
  const bodyBytes = Buffer.byteLength(body, "utf8");
  if (bodyBytes > WEBHOOK_MAX_BODY_BYTES) {
    log.warn("[GithubWebhook] Body over the size cap", {
      contentLength: declaredBytes,
      bodyBytes,
    });
    return payloadTooLarge();
  }

  const signature = req.headers.get("x-hub-signature-256");
  const deliveryId = req.headers.get("x-github-delivery");
  const event = req.headers.get("x-github-event");

  if (!isValidSignature(body, signature, webhookSecret)) {
    log.warn("[GithubWebhook] Invalid signature", {
      signature: maskSignature(signature),
    });
    return unauthorized();
  }

  if (!deliveryId || !event) {
    return badRequest("Missing GitHub webhook headers");
  }

  // Acknowledge ignored events without reserving a WebhookDelivery idempotency
  // row — they have no handler and would otherwise grow the table indefinitely.
  if (IGNORED_EVENTS.has(event)) {
    log.info("[GithubWebhook] Ignored event acknowledged (no-op)", { event, deliveryId });
    return success({ ok: true, ignored: true });
  }

  let payload: Record<string, unknown>;
  try {
    const parsed = JSON.parse(body) as unknown;
    payload =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
  } catch {
    return badRequest("Invalid JSON body");
  }

  // Reserve the idempotency slot but only short-circuit when an earlier
  // dispatch actually succeeded (processedAt non-null). A redelivery for a
  // dispatch that previously threw will fall through and re-run the handler.
  const delivery = await prisma.webhookDelivery.upsert({
    where: { deliveryId },
    create: { deliveryId, event },
    update: {},
    select: { processedAt: true },
  });

  if (delivery.processedAt) {
    log.info("[GithubWebhook] Duplicate delivery ignored", {
      deliveryId,
      event,
    });
    return success({ ok: true, duplicate: true });
  }

  try {
    log.info("[GithubWebhook] Dispatching", { deliveryId, event });
    await dispatchGithubWebhook(event, payload);
    await prisma.webhookDelivery.update({
      where: { deliveryId },
      data: { processedAt: new Date() },
    });
    return success({ ok: true });
  } catch (error) {
    return serverError(error, "POST /api/webhooks/github dispatch");
  }
}
