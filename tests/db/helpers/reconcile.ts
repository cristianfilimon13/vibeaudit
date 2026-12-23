import { onTestFinished } from "vitest";
import type { Prisma } from "@/generated/prisma";
import { surrogateFingerprint } from "@/lib/audit/fingerprint";
import { dbClient } from "../setup";

// Reconcile starts its own transaction, so seed committed rows and clean up
// only the test's project (via the user cascade) and its dedicated prompt.
export async function comparativeRuns() {
  const suffix = crypto.randomUUID();
  const user = await dbClient.user.create({
    data: { email: `reconcile-${suffix}@example.com` },
  });
  const prompt = await dbClient.auditPrompt.create({
    data: {
      domain: "SECURITY",
      version: 100_000_000 + Math.floor(Math.random() * 900_000_000),
      name: "Security",
      content: "Audit security",
    },
  });
  onTestFinished(async () => {
    await dbClient.user.delete({ where: { id: user.id } });
    await dbClient.auditPrompt.delete({ where: { id: prompt.id } });
  });
  const project = await dbClient.project.create({
    data: { userId: user.id, name: suffix, slug: suffix, repoPath: "/tmp/reconcile" },
  });

  async function next(previousRunId?: string) {
    if (previousRunId) {
      await dbClient.auditRun.update({
        where: { id: previousRunId },
        data: { status: "COMPLETED", completedAt: new Date() },
      });
    }
    const run = await dbClient.auditRun.create({
      data: {
        projectId: project.id,
        previousRunId,
        slug: crypto.randomUUID(),
        branch: "main",
        engine: "codex_cli",
        status: "RECONCILING",
      },
    });
    const result = await dbClient.auditResult.create({
      data: {
        auditRunId: run.id, auditPromptId: prompt.id, promptVersion: prompt.version,
        markdownRaw: "## Grade: A", grade: "A",
      },
    });
    async function finding(overrides: Partial<Prisma.FindingUncheckedCreateInput> = {}) {
      const data = {
        severity: "HIGH" as const, category: "Security", source: "LLM" as const,
        title: "Missing check", description: "Request not checked", filePath: "src/api.ts",
        ...overrides, auditResultId: result.id,
      };
      return dbClient.finding.create({
        data: {
          ...data,
          fingerprint:
            overrides.fingerprint ?? surrogateFingerprint(result.id, data.source, data.filePath, data.title),
        },
      });
    }
    return { run, result, finding };
  }
  const prev = await next();
  const fresh = await next(prev.run.id);
  return { prev, fresh, next, project };
}
