import { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import {
  getAuthSession,
  parseBody,
  success,
  unauthorized,
  notFound,
  badRequest,
  serverError,
} from "@/lib/api/helpers";
import { acceptedRiskCreateSchema } from "@/lib/schemas/accepted-risk";
import { allocateArSeq } from "@/lib/accepted-risks/counter";
import { log } from "@/lib/logger";

type RouteContext = { params: Promise<{ id: string }> };

function formatArId(n: number): string {
  return `AR-${String(n).padStart(3, "0")}`;
}

interface NewArData {
  title: string;
  description: string | null;
  domains: string[];
  expiresAt: Date | null;
}

/**
 * Allocate an `arId` via the per-project counter and create the
 * AcceptedRisk in one transaction, so the sequence value and the row commit
 * together. The counter's row lock serializes concurrent creates — no collision,
 * no skew from soft-deleted rows.
 */
async function createAcceptedRisk(projectId: string, data: NewArData) {
  return prisma.$transaction(async (tx) => {
    const seq = await allocateArSeq(projectId, tx);
    return tx.acceptedRisk.create({
      data: { ...data, projectId, arId: formatArId(seq) },
    });
  });
}

export async function GET(_request: NextRequest, context: RouteContext) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    const { id: projectId } = await context.params;

    const project = await prisma.project.findFirst({
      where: { id: projectId, userId: session.user.id, deletedAt: null },
    });
    if (!project) return notFound("Project");

    const data = await prisma.acceptedRisk.findMany({
      where: { projectId, deletedAt: null },
      orderBy: { arId: "asc" },
      take: 100,
    });

    return success({ data });
  } catch (error) {
    return serverError(error, "GET /api/projects/[id]/accepted-risks");
  }
}

export async function POST(request: NextRequest, context: RouteContext) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    const { id: projectId } = await context.params;

    const project = await prisma.project.findFirst({
      where: { id: projectId, userId: session.user.id, deletedAt: null },
    });
    if (!project) return notFound("Project");

    const result = await parseBody(request);
    if ("error" in result) return result.error;

    const parsed = acceptedRiskCreateSchema.safeParse(result.data);
    if (!parsed.success) {
      return badRequest("Validation failed", parsed.error.flatten());
    }

    const acceptedRisk = await createAcceptedRisk(projectId, {
      title: parsed.data.title,
      description: parsed.data.description ?? null,
      domains: parsed.data.domains,
      expiresAt: parsed.data.expiresAt ? new Date(parsed.data.expiresAt) : null,
    });

    log.info("[AcceptedRisks] Created", {
      userId: session.user.id,
      projectId,
      arId: acceptedRisk.arId,
    });

    return success(acceptedRisk, 201);
  } catch (error) {
    return serverError(error, "POST /api/projects/[id]/accepted-risks");
  }
}
