import { NextRequest } from "next/server";
import {
  getAuthSession,
  success,
  unauthorized,
  notFound,
  serverError,
} from "@/lib/api/helpers";
import { editableAuditPromptContent } from "@/lib/audit/prompt-sanitizer";
import { log } from "@/lib/logger";
import { prisma } from "@/lib/prisma";

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(_request: NextRequest, context: RouteContext) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    const { id: projectId } = await context.params;

    const project = await prisma.project.findFirst({
      where: { id: projectId, userId: session.user.id, deletedAt: null },
    });
    if (!project) return notFound("Project");

    const prompts = await prisma.auditPrompt.findMany({
      where: { active: true },
      orderBy: { domain: "asc" },
      take: 50,
      include: {
        promptConfigs: {
          where: { projectId },
        },
      },
    });

    const data = prompts.map((prompt) => {
      const config = prompt.promptConfigs[0] ?? null;
      return {
        auditPromptId: prompt.id,
        domain: prompt.domain,
        name: prompt.name,
        baseContent: prompt.content,
        adaptedContent: config?.adaptedContent ?? null,
        userContent: editableAuditPromptContent(config?.userContent, prompt.domain),
        configId: config?.id ?? null,
        updatedAt: config?.updatedAt ?? null,
      };
    });

    log.debug("[Projects] prompt-configs fetched", { userId: session.user.id, projectId });
    return success({ data });
  } catch (error) {
    return serverError(error, "GET /api/projects/[id]/prompt-configs");
  }
}
