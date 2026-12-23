import type { NextRequest } from "next/server";
import { z } from "zod";

import {
  badRequest,
  getAuthSession,
  serverError,
  success,
  unauthorized,
} from "@/lib/api/helpers";
import {
  disconnectAccount,
  LastProviderError,
} from "@/lib/auth/connected-accounts";
import { log } from "@/lib/logger";

const providerParamSchema = z.object({
  provider: z.enum(["credentials", "github"]),
});

export async function DELETE(
  _req: NextRequest,
  { params }: { params: Promise<{ provider: string }> }
) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    const parsed = providerParamSchema.safeParse(await params);
    if (!parsed.success) {
      return badRequest("invalid_provider", parsed.error.flatten());
    }

    log.apiCall("ConnectedAccounts", "DELETE", {
      userId: session.user.id,
      provider: parsed.data.provider,
    });

    const result = await disconnectAccount(
      session.user.id,
      parsed.data.provider
    );

    return success(result);
  } catch (error) {
    if (error instanceof LastProviderError) {
      return badRequest("last_provider");
    }
    return serverError(error, "DELETE /api/auth/connected-accounts/[provider]");
  }
}
