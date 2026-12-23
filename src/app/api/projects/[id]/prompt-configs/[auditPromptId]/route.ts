import { NextRequest } from "next/server";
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
import { promptConfigUpdateSchema } from "@/lib/schemas/prompt-config";
import { log } from "@/lib/logger";
import { editableAuditPromptContent } from "@/lib/audit/prompt-sanitizer";

type RouteContext = { params: Promise<{ id: string; auditPromptId: string }> };

export async function PATCH(request: NextRequest, context: RouteContext) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    const { id: projectId, auditPromptId } = await context.params;

    const project = await prisma.project.findFirst({
      where: { id: projectId, userId: session.user.id, deletedAt: null },
    });
    if (!project) return notFound("Project");
    if (session.user.role !== "ADMIN") return forbidden("Admin access required");

    const prompt = await prisma.auditPrompt.findFirst({
      where: { id: auditPromptId, active: true },
    });
    if (!prompt) return notFound("AuditPrompt");

    const result = await parseBody(request);
    if ("error" in result) return result.error;

    const parsed = promptConfigUpdateSchema.safeParse(result.data);
    if (!parsed.success) {
      return badRequest("Validation failed", parsed.error.flatten());
    }

    const userContent = editableAuditPromptContent(parsed.data.userContent, prompt.domain);

    const config = await prisma.projectPromptConfig.upsert({
      where: {
        projectId_auditPromptId: { projectId, auditPromptId },
      },
      update: {
        userContent,
        updatedAt: new Date(),
      },
      create: {
        projectId,
        auditPromptId,
        userContent,
      },
    });

    log.info("[PromptConfigs] userContent updated", {
      userId: session.user.id,
      projectId,
      auditPromptId,
    });

    return success(config);
  } catch (error) {
    return serverError(error, "PATCH /api/projects/[id]/prompt-configs/[auditPromptId]");
  }
}
