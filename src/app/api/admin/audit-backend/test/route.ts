import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NextRequest } from "next/server";
import { z } from "zod";

import {
  badRequest, forbidden, getAuthSession, parseBody, serverError, success, unauthorized,
} from "@/lib/api/helpers";
import { enforceUserRateLimit } from "@/lib/api/rate-limit-user";
import { CLI_ENGINES, CLI_MODEL_NAME, cliModelLabel } from "@/lib/audit/cli-model";
import { getCliModelSetting } from "@/lib/audit/cli-settings";
import { CodexModelRefusedError } from "@/lib/audit/codex-cli-client";
import { AUDIT_ENGINE_DISPLAY_LABELS } from "@/lib/audit/engine-labels";
import { publicFailureText } from "@/lib/audit/failure-text";
import { sendQualityPrompt } from "@/lib/audit/quality-llm";
import { validateEnv } from "@/lib/env";
import { log } from "@/lib/logger";

const schema = z.object({ engine: z.enum(CLI_ENGINES) }).strict();

export async function POST(request: NextRequest) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();
    if (!session.user.isSuperAdmin) return forbidden("Super-admin required");

    const limited = await enforceUserRateLimit(session.user.id, "credential", {
      windowMs: 60_000,
      maxRequests: validateEnv().RATE_LIMIT_CREDENTIAL_PER_MIN,
    });
    if (limited) return limited;

    const body = await parseBody(request);
    if ("error" in body) return body.error;
    const parsed = schema.safeParse(body.data);
    if (!parsed.success) return badRequest("Choose a CLI to test.");
    const { engine } = parsed.data;
    const { model } = await getCliModelSetting(engine);
    const label = AUDIT_ENGINE_DISPLAY_LABELS[engine];
    const repoPath = await mkdtemp(join(tmpdir(), "vibeaudit-model-test-"));
    try {
      const { response } = await sendQualityPrompt(
        "Reply with only OK. Do not use tools.",
        "Connection test.",
        {
          engine, model, repoPath, cliTools: [], cliMaxTurns: 1, cliTimeoutMs: 45_000,
          apiModel: validateEnv().AUDIT_QUALITY_MODEL,
        }
      );
      if (!/^OK[.!]?$/i.test(response.content.trim())) {
        return badRequest(`${label} did not return the expected answer. Check the server log.`);
      }
      // Claude reports the actual model behind an alias. Codex only confirms
      // the requested model (or that it used its own configuration).
      const answered = engine === "claude_cli" && response.model !== "cli" && CLI_MODEL_NAME.test(response.model)
        ? response.model
        : cliModelLabel(model);
      return success({ model: answered });
    } catch (error) {
      if (error instanceof CodexModelRefusedError) {
        return badRequest(publicFailureText(error, { phase: "launch" }));
      }
      log.apiError(label, "test model", error);
      const detail = error instanceof Error ? error.message : "";
      if (/issue with the selected model|model (?:not found|is unavailable)/i.test(detail)) {
        return badRequest(`${label} refused this model. Check the name and your account's access.`);
      }
      if (/timeout after/.test(detail)) return badRequest(`${label} did not answer within 45 seconds.`);
      return badRequest(`${label} could not answer. Check the CLI login and the server log.`);
    } finally {
      await rm(repoPath, { recursive: true, force: true });
    }
  } catch (error) {
    return serverError(error, "POST /api/admin/audit-backend/test");
  }
}
