import { NextRequest } from "next/server";
import { z } from "zod";
import { AuditDomain } from "@/generated/prisma";
import { prisma } from "@/lib/prisma";
import {
  getAuthSession,
  parseBody,
  parsePagination,
  success,
  unauthorized,
  forbidden,
  badRequest,
  serverError,
} from "@/lib/api/helpers";
import { PROMPT_CONTENT_MAX_CHARS } from "@/lib/schemas/prompt-config";
import { log } from "@/lib/logger";

const promptCreateSchema = z.object({
  domain: z.nativeEnum(AuditDomain),
  name: z.string().min(1).max(200),
  content: z.string().min(1).max(PROMPT_CONTENT_MAX_CHARS),
  version: z.number().int().positive().optional(),
});

export async function GET(request: NextRequest) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();
    if (session.user.role !== "ADMIN") return forbidden("Admin access required");

    const { searchParams } = request.nextUrl;
    const { page, limit, skip } = parsePagination(searchParams);

    const [data, total] = await Promise.all([
      prisma.auditPrompt.findMany({
        skip,
        take: limit,
        orderBy: [{ domain: "asc" }, { version: "desc" }],
      }),
      prisma.auditPrompt.count(),
    ]);

    return success({
      data,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    return serverError(error, "GET /api/admin/prompts");
  }
}

export async function POST(request: NextRequest) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();
    if (session.user.role !== "ADMIN") return forbidden("Admin access required");

    const result = await parseBody(request);
    if ("error" in result) return result.error;

    const parsed = promptCreateSchema.safeParse(result.data);
    if (!parsed.success) {
      return badRequest("Validation failed", parsed.error.flatten());
    }

    const latestVersion = await prisma.auditPrompt.findFirst({
      where: { domain: parsed.data.domain },
      orderBy: { version: "desc" },
      select: { version: true },
    });

    const nextVersion = parsed.data.version || (latestVersion?.version || 0) + 1;

    const prompt = await prisma.auditPrompt.create({
      data: {
        domain: parsed.data.domain,
        name: parsed.data.name,
        content: parsed.data.content,
        version: nextVersion,
        active: true,
      },
    });

    log.info("[Admin] Prompt created", {
      action: "create",
      entity: "auditPrompt",
      domain: parsed.data.domain,
      version: nextVersion,
    });

    return success(prompt, 201);
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.includes("Unique constraint")
    ) {
      return badRequest("This domain + version combination already exists");
    }
    return serverError(error, "POST /api/admin/prompts");
  }
}
