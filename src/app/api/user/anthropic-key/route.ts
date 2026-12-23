import { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import {
  badRequest,
  getAuthSession,
  parseBody,
  serverError,
  success,
  unauthorized,
} from "@/lib/api/helpers";
import { enforceUserRateLimit } from "@/lib/api/rate-limit-user";
import { validateEnv } from "@/lib/env";
import {
  normalizeAnthropicKeyError,
  verifyAnthropicApiKey,
} from "@/lib/audit/anthropic-key";
import {
  decryptAnthropicKey,
  encryptAnthropicKey,
  maskAnthropicKey,
} from "@/lib/crypto/anthropic-key-encryption";
import { anthropicApiKeySchema } from "@/lib/schemas/user";
import { log } from "@/lib/logger";

export async function GET() {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    const user = await prisma.user.findUnique({
      where: { id: session.user.id },
      select: {
        anthropicApiKeyEncrypted: true,
        anthropicApiKeyStatus: true,
        anthropicApiKeyLastVerifiedAt: true,
      },
    });

    if (!user?.anthropicApiKeyEncrypted) {
      return success({ configured: false, masked: null, status: "missing" });
    }

    try {
      const apiKey = decryptAnthropicKey(user.anthropicApiKeyEncrypted);
      return success({
        configured: true,
        masked: maskAnthropicKey(apiKey),
        status: user.anthropicApiKeyStatus ?? "valid",
        lastVerifiedAt: user.anthropicApiKeyLastVerifiedAt,
      });
    } catch (error) {
      log.error("[AnthropicKey] Decrypt failed", {
        userId: session.user.id,
        error: error instanceof Error ? error.message : String(error),
      });
      return success({
        configured: true,
        masked: null,
        status: "invalid",
        error: "Stored key could not be decrypted",
      });
    }
  } catch (error) {
    return serverError(error, "GET /api/user/anthropic-key");
  }
}

export async function PUT(request: NextRequest) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    const limited = await enforceUserRateLimit(session.user.id, "credential", {
      windowMs: 60_000,
      maxRequests: validateEnv().RATE_LIMIT_CREDENTIAL_PER_MIN,
    });
    if (limited) return limited;

    const body = await parseBody(request);
    if ("error" in body) return body.error;

    const parsed = anthropicApiKeySchema.safeParse(body.data);
    if (!parsed.success) {
      return badRequest("Validation failed", parsed.error.flatten());
    }

    const { apiKey } = parsed.data;

    try {
      await verifyAnthropicApiKey(apiKey);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Anthropic key verification failed";
      log.warn("[AnthropicKey] PUT rejected", {
        userId: session.user.id,
        error: message,
      });
      return badRequest("Anthropic key could not be verified");
    }

    await prisma.user.update({
      where: { id: session.user.id },
      data: {
        anthropicApiKeyEncrypted: encryptAnthropicKey(apiKey),
        anthropicApiKeyStatus: "valid",
        anthropicApiKeyLastVerifiedAt: new Date(),
      },
    });

    log.info("[AnthropicKey] Saved", { userId: session.user.id });

    return success({
      configured: true,
      masked: maskAnthropicKey(apiKey),
      status: "valid",
    });
  } catch (error) {
    return serverError(error, "PUT /api/user/anthropic-key");
  }
}

export async function POST() {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    const limited = await enforceUserRateLimit(session.user.id, "credential", {
      windowMs: 60_000,
      maxRequests: validateEnv().RATE_LIMIT_CREDENTIAL_PER_MIN,
    });
    if (limited) return limited;

    const user = await prisma.user.findUnique({
      where: { id: session.user.id },
      select: { anthropicApiKeyEncrypted: true },
    });

    if (!user?.anthropicApiKeyEncrypted) {
      return badRequest("Add your Anthropic API key before testing the connection");
    }

    let apiKey: string;
    try {
      apiKey = decryptAnthropicKey(user.anthropicApiKeyEncrypted);
    } catch (error) {
      log.error("[AnthropicKey] Decrypt failed during test", {
        userId: session.user.id,
        error: error instanceof Error ? error.message : String(error),
      });
      await prisma.user.update({
        where: { id: session.user.id },
        data: { anthropicApiKeyStatus: "invalid" },
      });
      return badRequest("Stored key could not be decrypted");
    }

    try {
      await verifyAnthropicApiKey(apiKey);
    } catch (error) {
      const message = normalizeAnthropicKeyError(error);
      await prisma.user.update({
        where: { id: session.user.id },
        data: { anthropicApiKeyStatus: "invalid" },
      });
      return badRequest(message);
    }

    await prisma.user.update({
      where: { id: session.user.id },
      data: {
        anthropicApiKeyStatus: "valid",
        anthropicApiKeyLastVerifiedAt: new Date(),
      },
    });

    log.info("[AnthropicKey] Tested", { userId: session.user.id });

    return success({
      configured: true,
      masked: maskAnthropicKey(apiKey),
      status: "valid",
    });
  } catch (error) {
    return serverError(error, "POST /api/user/anthropic-key");
  }
}

export async function DELETE() {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    await prisma.user.update({
      where: { id: session.user.id },
      data: {
        anthropicApiKeyEncrypted: null,
        anthropicApiKeyStatus: null,
        anthropicApiKeyLastVerifiedAt: null,
      },
    });

    log.info("[AnthropicKey] Removed", { userId: session.user.id });

    return success({ configured: false, masked: null, status: "missing" });
  } catch (error) {
    return serverError(error, "DELETE /api/user/anthropic-key");
  }
}
