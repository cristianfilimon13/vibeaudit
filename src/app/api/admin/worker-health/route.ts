import {
  getAuthSession,
  success,
  unauthorized,
  forbidden,
  serverError,
} from "@/lib/api/helpers";
import { getAuditBackendStatus } from "@/lib/audit/backend";
import { log } from "@/lib/logger";

export async function GET() {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();
    if (session.user.role !== "ADMIN") return forbidden("Admin access required");

    // Check Redis connectivity
    let redisOk = false;
    try {
      const { getRedisConnection } = await import("@/lib/queue/client");
      const conn = getRedisConnection();
      await conn.ping();
      redisOk = true;
    } catch {
      redisOk = false;
    }

    const engine = await getAuditBackendStatus();

    log.debug("[Admin] worker-health polled", { userId: session.user.id });
    return success({
      redis: redisOk,
      backend: engine.engine,
      engine: engine.engine,
      engineSource: engine.source,
      engineAvailable: engine.available,
      engineError: engine.error,
    });
  } catch (error) {
    return serverError(error, "GET /api/admin/worker-health");
  }
}
