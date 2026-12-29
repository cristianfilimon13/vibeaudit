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
import { engineUnavailableReason, normalizeAuditEngine } from "@/lib/audit/backend";
import { CLI_MODEL_HINT, CLI_MODEL_NAME } from "@/lib/audit/cli-model";
import { getEngineSettings, saveEngineSettings } from "@/lib/audit/engine-settings";
import { log } from "@/lib/logger";

const model = z.string().trim().refine(value => !value || CLI_MODEL_NAME.test(value), CLI_MODEL_HINT);
const schema = z.object({
  backend: z.string().optional(),
  engine: z.string().nullable().optional(),
  claudeModel: model.optional(),
  codexModel: model.optional(),
}).refine(data => Object.keys(data).length > 0, "Choose an engine or a model.");

export async function GET() {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();
    if (!session.user.isSuperAdmin) return forbidden("Super-admin required");

    log.debug("[Admin] audit-backend status fetched", { userId: session.user.id });
    return success(await getEngineSettings());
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
      return badRequest(parsed.error.issues[0].message, parsed.error.flatten());
    }

    const { backend, claudeModel, codexModel } = parsed.data;
    const requested = parsed.data.engine === undefined ? backend : parsed.data.engine;
    const engine = requested == null ? requested : normalizeAuditEngine(requested);
    if (requested != null && !engine) return badRequest("Unknown audit engine.");
    const reason = engine && engineUnavailableReason(engine);
    if (reason) return badRequest(reason);

    await saveEngineSettings(engine, claudeModel, codexModel);

    log.apiCall("Admin", "POST /api/admin/audit-backend", { userId: session.user.id, engine });
    return success(await getEngineSettings());
  } catch (error) {
    return serverError(error, "POST /api/admin/audit-backend");
  }
}
