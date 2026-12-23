import { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import {
  getAuthSession,
  parseBody,
  success,
  unauthorized,
  badRequest,
  serverError,
} from "@/lib/api/helpers";
import { enforceUserRateLimit } from "@/lib/api/rate-limit-user";
import { validateEnv } from "@/lib/env";
import { githubTokenSchema } from "@/lib/schemas/user";
import {
  encryptToken,
  decryptToken,
  maskToken,
  credentialPrefixForLog,
} from "@/lib/crypto/token-encryption";
import { verifyConnection } from "@/lib/github/client";
import { log } from "@/lib/logger";

export async function GET() {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    const user = await prisma.user.findUnique({
      where: { id: session.user.id },
      select: { githubTokenEncrypted: true },
    });

    if (!user?.githubTokenEncrypted) {
      return success({ configured: false, masked: null });
    }

    let pat: string;
    try {
      pat = decryptToken(user.githubTokenEncrypted);
    } catch (error) {
      log.error("[GithubToken] Decrypt failed", {
        userId: session.user.id,
        error: error instanceof Error ? error.message : String(error),
      });
      return success({
        configured: true,
        masked: null,
        error: "Stored token could not be decrypted",
      });
    }

    const masked = maskToken(pat);

    // Each check is a call to GitHub, and Settings asks on every load. Over
    // the per-user limit the route answers from the stored state, not with a
    // 429: a refresh of Settings must not read as an error.
    const overLimit = await enforceUserRateLimit(
      session.user.id,
      "github-token-verify",
      {
        windowMs: 60_000,
        maxRequests: validateEnv().RATE_LIMIT_CREDENTIAL_PER_MIN,
      }
    );
    if (overLimit) {
      return success({ configured: true, masked, checked: false });
    }

    try {
      const info = await verifyConnection(pat);
      return success({
        configured: true,
        masked,
        checked: true,
        login: info.login,
        scopes: info.scopes,
      });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Token verification failed";
      log.warn("[GithubToken] Verification failed", {
        userId: session.user.id,
        credentialPrefix: credentialPrefixForLog(pat),
        error: message,
      });
      return success({ configured: true, masked, checked: true, error: message });
    }
  } catch (error) {
    return serverError(error, "GET /api/user/github-token");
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

    const parsed = githubTokenSchema.safeParse(body.data);
    if (!parsed.success) {
      return badRequest("Validation failed", parsed.error.flatten());
    }

    const { token } = parsed.data;
    const masked = maskToken(token);
    const credentialPrefix = credentialPrefixForLog(token);

    let login: string;
    let scopes: string[];
    try {
      const info = await verifyConnection(token);
      login = info.login;
      scopes = info.scopes;
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Token verification failed";
      log.warn("[GithubToken] PUT rejected", {
        userId: session.user.id,
        credentialPrefix,
        error: message,
      });
      return badRequest(message);
    }

    // Gate on the `repo` scope at save time so a token that
    // can't read private repositories fails fast here instead of surfacing as a
    // confusing clone failure later. Classic PATs surface their scopes via the
    // `x-oauth-scopes` header; fine-grained PATs return an empty list, in which
    // case we cannot verify scopes — allow with a warning rather than blocking
    // perfectly valid fine-grained tokens.
    if (scopes.length > 0 && !scopes.includes("repo")) {
      log.warn("[GithubToken] PUT rejected — missing repo scope", {
        userId: session.user.id,
        credentialPrefix,
        scopes,
      });
      return badRequest(
        "GitHub token is missing the repo scope. Classic PATs require the repo scope for private repository access."
      );
    }
    if (scopes.length === 0) {
      log.warn("[GithubToken] PUT accepted with unverifiable scopes (fine-grained PAT)", {
        userId: session.user.id,
        credentialPrefix,
      });
    }

    const ciphertext = encryptToken(token);
    await prisma.user.update({
      where: { id: session.user.id },
      data: { githubTokenEncrypted: ciphertext },
    });

    log.info("[GithubToken] Saved", {
      userId: session.user.id,
      credentialPrefix,
      login,
    });

    return success({ configured: true, masked, login, scopes });
  } catch (error) {
    return serverError(error, "PUT /api/user/github-token");
  }
}

export async function DELETE() {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    await prisma.user.update({
      where: { id: session.user.id },
      data: { githubTokenEncrypted: null },
    });

    log.info("[GithubToken] Removed", { userId: session.user.id });

    return success({ configured: false, masked: null });
  } catch (error) {
    return serverError(error, "DELETE /api/user/github-token");
  }
}
