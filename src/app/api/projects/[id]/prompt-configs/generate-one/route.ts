import { NextRequest, NextResponse } from "next/server";
import { readProjectActivity } from "@/lib/audit/project-activity";
import { acquireProjectLock } from "@/lib/queue/project-lock";
import { prisma } from "@/lib/prisma";
import {
  getAuthSession,
  parseBody,
  success,
  unauthorized,
  notFound,
  badRequest,
  conflict,
  forbidden,
  serverError,
  serviceUnavailable,
} from "@/lib/api/helpers";
import { generateSinglePrompt } from "@/lib/audit/prompt-generator";
import { CloneRebuildError, ensureSafeClone } from "@/lib/github/ensure-safe-clone";
import { resolveLocalPath } from "@/lib/github/repo-manager";
import { ensureFsWorkingCopy, FsWorkingCopyError } from "@/lib/repo/fs-working-copy";
import { isGithubRepoType } from "@/lib/schemas/project";
import { AuditDomain } from "@/generated/prisma";
import { estimateJobCost } from "@/lib/usage/enforce";
import { log } from "@/lib/logger";
import { resolveLaunchGate } from "@/lib/audit/launch-gate";
import { auditEngineEnum } from "@/lib/schemas/audit-run";
import { z } from "zod";

const VALID_DOMAINS = Object.values(AuditDomain);

const schema = z.object({
  domain: z.string().refine((d) => VALID_DOMAINS.includes(d as AuditDomain), {
    message: "Invalid domain",
  }),
  engine: auditEngineEnum.optional(),
});

type RouteContext = { params: Promise<{ id: string }> };

// Track in-flight single-domain generations
const generating = new Map<
  string,
  { domain: AuditDomain; startedAt: number; error?: string }
>();

export async function GET(_request: NextRequest, context: RouteContext) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    const { id: projectId } = await context.params;

    const project = await prisma.project.findFirst({
      where: { id: projectId, userId: session.user.id, deletedAt: null },
      select: { id: true },
    });
    if (!project) return notFound("Project");

    const key = projectId;
    const active = generating.get(key);

    if (active) {
      if (active.error) {
        const error = active.error;
        generating.delete(key);
        return success({ status: "failed", domain: active.domain, error });
      }
      return success({
        status: "generating",
        domain: active.domain,
        elapsed: Math.round((Date.now() - active.startedAt) / 1000),
      });
    }

    return success({ status: "idle" });
  } catch (error) {
    return serverError(error, "GET /api/projects/[id]/prompt-configs/generate-one");
  }
}

export async function POST(request: NextRequest, context: RouteContext) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    const { id: projectId } = await context.params;

    const project = await prisma.project.findFirst({
      where: { id: projectId, userId: session.user.id, deletedAt: null },
      select: { id: true, repoType: true, repoPath: true, branch: true, useByok: true },
    });
    if (!project) return notFound("Project");
    if (session.user.role !== "ADMIN") return forbidden("Admin access required");

    const result = await parseBody(request);
    if ("error" in result) return result.error;

    const parsed = schema.safeParse(result.data);
    if (!parsed.success) {
      return badRequest("Validation failed", parsed.error.flatten());
    }

    const domain = parsed.data.domain as AuditDomain;
    const requestedEngine = parsed.data.engine;
    const key = projectId;

    if (generating.has(key)) {
      return badRequest("A prompt generation is already in progress for this project");
    }

    if (requestedEngine && !session.user.isSuperAdmin) {
      return forbidden("Only super-admins can select audit engines");
    }

    // Claim the slot before the first await: a second POST that arrives while
    // this one is still preparing must see it. Every path that does not start
    // the generation frees it again (the finally below).
    generating.set(key, { domain, startedAt: Date.now() });
    let checkout: Awaited<ReturnType<typeof acquireProjectLock>> | undefined;
    let started = false;
    try {
      const gate = await resolveLaunchGate(project, session, {
        requestedEngine,
        estimatedCost: estimateJobCost("PROMPT_GEN_ONE"),
        byokMissingKeyMessage:
          "Add your Anthropic API key before generating prompts for this BYOK project",
      });
      if (gate instanceof NextResponse) return gate;
      const { engine } = gate;

      // The CLI reads the local checkout: the managed clone for GitHub, the
      // working copy for filesystem — never the source directory.
      const lock = await acquireProjectLock(projectId);
      checkout = lock;
      if (!lock.held) return conflict("audit_in_progress");
      if (await readProjectActivity(projectId)) return conflict("audit_in_progress");
      const { signal } = lock;
      let localPath: string;
      if (isGithubRepoType(project.repoType)) {
        await ensureSafeClone(project, signal);
        localPath = resolveLocalPath(project);
      } else {
        localPath = await ensureFsWorkingCopy({
          projectId: project.id,
          sourcePath: project.repoPath,
          branch: project.branch,
        }, { signal });
      }

      // Fire and forget — run in background, return immediately
      signal.throwIfAborted();
      void generateSinglePrompt(project.id, localPath, project.branch, domain, {
        engine,
        signal,
      })
        .then(() => {
          log.info("[PromptConfigs] Single prompt generated", {
            userId: session.user.id,
            projectId,
            domain,
          });
          generating.delete(key);
        })
        .catch((error) => {
          const message = error instanceof Error ? error.message : String(error);
          log.error("[PromptConfigs] Single prompt generation failed", {
            projectId,
            domain,
            error: message,
          });
          // Keep in map with error — polling will read it and clean up
          const entry = generating.get(key);
          if (entry) entry.error = message;
        })
        .finally(() => lock.release())
        .catch((error) => {
          log.error("[PromptConfigs] Failed to release checkout", { projectId, error: String(error) });
        });
      started = true;

      return success({ domain, status: "generating" }, 202);
    } finally {
      if (!started) {
        generating.delete(key);
        await checkout?.release();
      }
    }
  } catch (error) {
    if (error instanceof FsWorkingCopyError) {
      log.warn("[PromptConfigs] Working copy failed", { error: error.message });
      return badRequest(error.publicMessage, { code: error.code });
    }
    if (error instanceof CloneRebuildError) {
      return serviceUnavailable(error.message, { code: error.code });
    }
    return serverError(
      error,
      "POST /api/projects/[id]/prompt-configs/generate-one"
    );
  }
}
