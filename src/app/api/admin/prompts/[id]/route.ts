import { NextRequest } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import {
  getAuthSession,
  parseBody,
  success,
  unauthorized,
  forbidden,
  notFound,
  badRequest,
  serverError,
} from "@/lib/api/helpers";
import { PROMPT_CONTENT_MAX_CHARS } from "@/lib/schemas/prompt-config";
import { log } from "@/lib/logger";

const promptUpdateSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  content: z.string().min(1).max(PROMPT_CONTENT_MAX_CHARS).optional(),
  active: z.boolean().optional(),
});

type RouteContext = { params: Promise<{ id: string }> };

export async function PATCH(request: NextRequest, context: RouteContext) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();
    if (session.user.role !== "ADMIN") return forbidden("Admin access required");

    const { id } = await context.params;

    const existing = await prisma.auditPrompt.findUnique({ where: { id } });
    if (!existing) return notFound("Audit prompt");

    const result = await parseBody(request);
    if ("error" in result) return result.error;

    const parsed = promptUpdateSchema.safeParse(result.data);
    if (!parsed.success) {
      return badRequest("Validation failed", parsed.error.flatten());
    }

    const prompt = await prisma.auditPrompt.update({
      where: { id },
      data: parsed.data,
    });

    log.info("[Admin] Prompt updated", {
      action: "update",
      entity: "auditPrompt",
      promptId: id,
      domain: existing.domain,
    });

    return success(prompt);
  } catch (error) {
    return serverError(error, "PATCH /api/admin/prompts/[id]");
  }
}
