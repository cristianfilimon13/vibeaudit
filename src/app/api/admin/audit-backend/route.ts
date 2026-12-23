import { NextRequest } from "next/server";
import { z } from "zod";
import {
  getAuthSession,
  parseBody,
  badRequest,
  forbidden,
  success,
  unauthorized,
  serverError,
} from "@/lib/api/helpers";
import {
  getAuditBackendStatus,
  normalizeAuditEngine,
  setPersistedAuditBackend,
} from "@/lib/audit/backend";
import { isAnthropicKeyEngine } from "@/lib/audit/engine-helpers";
import { log } from "@/lib/logger";

const schema = z.object({
  backend: z.string().optional(),
  engine: z.string().optional(),
});

export async function GET() {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();
    if (!session.user.isSuperAdmin) return forbidden("Super-admin required");

    log.debug("[Admin] audit-backend status fetched", { userId: session.user.id });
    return success(await getAuditBackendStatus());
  } catch (error) {
    return serverError(error, "GET /api/admin/audit-backend");
  }
}

export async function POST(request: NextRequest) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();
    if (!session.user.isSuperAdmin) return forbidden("Super-admin required");

    const result = await parseBody(request);
    if ("error" in result) return result.error;

    const parsed = schema.safeParse(result.data);
    if (!parsed.success) {
      return badRequest("Invalid request body", parsed.error.flatten());
    }

    const engine = normalizeAuditEngine(parsed.data.engine ?? parsed.data.backend);
    if (!engine) {
      return badRequest(
        "Invalid engine. Use 'claude_sdk', 'claude_api', 'claude_cli', or 'codex_cli'"
      );
    }

    // Read process.env directly (not validateEnv()): mirrors validateBackend() in
    // backend.ts, which keeps ANTHROPIC_API_KEY live because validateEnv() caches.
    if (isAnthropicKeyEngine(engine) && !process.env.ANTHROPIC_API_KEY) {
      return badRequest("Claude API/SDK engine selected but ANTHROPIC_API_KEY is missing.");
    }

    await setPersistedAuditBackend(engine);

    log.apiCall("Admin", "POST /api/admin/audit-backend", { userId: session.user.id, engine });
    return success(await getAuditBackendStatus());
  } catch (error) {
    return serverError(error, "POST /api/admin/audit-backend");
  }
}
