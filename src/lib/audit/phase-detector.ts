import { prisma } from "@/lib/prisma";
import { log } from "@/lib/logger";
import { AuditDomain } from "@/generated/prisma";
import { DOMAIN_META } from "@/lib/domain-labels";
import { parseProjectConfig } from "@/lib/schemas/project-config";
import { getActiveDomains } from "./active-domains";
import { resolveClaudeKeyForRun, type ClaudeKeyConfig } from "./anthropic-key";
import { resolveAuditBackend, type KeySource } from "./backend";
import { sendPlainPrompt } from "./engine-dispatch";
import { isAnthropicKeyEngine, isPlatformBilledEngine, type AuditEngine } from "./engine-helpers";
import { defaultOpenRouterModelId } from "./openrouter-models";
import { resolveUsageCostOverride } from "./refinement/reviewer/client";
import { recordUsage } from "@/lib/usage/record";

const PHASE_DETECTOR_SYSTEM = `You are an expert code auditor planning the execution order for a multi-domain audit.

Given a project's tech stack and the list of audit domains with their prompt summaries, determine the optimal execution order. Some domains inform others and must run first. Others are independent and can run in parallel.

Rules:
- Architecture ALWAYS runs first — it establishes the baseline understanding
- Security, Code Quality, and Performance are foundational — run early
- Domains that depend on architecture understanding come after Architecture
- Independent domains can be grouped into parallel phases
- Each phase runs all its domains in parallel, then the next phase starts
- Every domain must appear exactly once
- Aim for 4-7 phases to balance speed and dependency ordering

CRITICAL: Respond with ONLY a JSON array of arrays. Each inner array is a phase (domains run in parallel). Example:
[["ARCHITECTURE"],["SECURITY","CODE_QUALITY"],["PERFORMANCE","TESTING"]]

No explanation, no markdown, no code fences. Just the raw JSON array.`;

export interface DetectedPhases {
  phases: AuditDomain[][];
  detectedAt: string;
}

// One short completion: the same bound for a CLI spawn and an API call.
const PHASE_DETECT_TIMEOUT_MS = 120_000;

/**
 * The Anthropic key a detection spends. Only a BYOK detection on an Anthropic
 * engine reads the user's key; every other detection runs on the managed key.
 */
async function resolveDetectionKey(
  projectId: string,
  engine: AuditEngine,
  keySource: KeySource
): Promise<ClaudeKeyConfig> {
  if (!isAnthropicKeyEngine(engine) || keySource === "managed") return { source: "managed" };
  const project = await prisma.project.findFirst({
    where: { id: projectId, deletedAt: null },
    select: { id: true, userId: true, useByok: true },
  });
  if (!project) throw new Error(`Project ${projectId} not found`);
  return resolveClaudeKeyForRun({ keySource, project });
}

/**
 * Plan the order of the audit domains. A run passes its own engine, model, key
 * source and signal in `usage`, so the detection runs and bills where the run
 * does. Without `usage.engine`, the instance engine runs it on the managed key.
 */
export async function detectAuditPhases(
  projectId: string,
  repoPath: string,
  usage?: {
    userId: string;
    auditRunId?: string;
    engine?: AuditEngine;
    engineModel?: string | null;
    keySource?: KeySource;
    signal?: AbortSignal;
  }
): Promise<DetectedPhases> {
  // Get project prompts to understand what's configured
  const configs = await prisma.projectPromptConfig.findMany({
    where: { projectId },
    select: {
      auditPrompt: { select: { domain: true, name: true } },
      userContent: true,
      adaptedContent: true,
    },
  });

  // Build domain summaries. Schedule only the domains that will actually run
  // (getActiveDomains()). Enumerating the whole AuditDomain enum would include
  // a domain whose prompt is inactive.
  const allDomains = await getActiveDomains();
  const domainSummaries = allDomains.map((domain) => {
    const config = configs.find((c) => c.auditPrompt.domain === domain);
    const meta = DOMAIN_META[domain];
    const hasPrompt = !!(config?.userContent || config?.adaptedContent);
    const promptPreview = config?.userContent?.slice(0, 200) || config?.adaptedContent?.slice(0, 200) || "base template";
    return `- ${domain} (${meta?.label ?? domain}): ${hasPrompt ? "custom prompt" : "default template"} — ${promptPreview}`;
  });

  // Detect tech stack from repo (lightweight)
  let techStack = "Unknown";
  try {
    const fs = await import("fs/promises");
    const path = await import("path");
    const pkgPath = path.join(repoPath, "package.json");
    const pkg = JSON.parse(await fs.readFile(pkgPath, "utf-8"));
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    const techs: string[] = [];
    if (deps.next) techs.push("Next.js");
    if (deps.react) techs.push("React");
    if (deps.vue) techs.push("Vue");
    if (deps.angular) techs.push("Angular");
    if (deps.express) techs.push("Express");
    if (deps.prisma || deps["@prisma/client"]) techs.push("Prisma");
    if (deps.flutter || pkg.name?.includes("flutter")) techs.push("Flutter");
    if (deps.typescript) techs.push("TypeScript");
    techStack = techs.length > 0 ? techs.join(", ") : `Node.js (${Object.keys(deps).length} deps)`;
  } catch {
    // Try pubspec.yaml for Flutter
    try {
      const fs = await import("fs/promises");
      const path = await import("path");
      const pubspec = await fs.readFile(path.join(repoPath, "pubspec.yaml"), "utf-8");
      techStack = "Flutter/Dart";
      if (pubspec.includes("firebase")) techStack += ", Firebase";
      if (pubspec.includes("riverpod")) techStack += ", Riverpod";
    } catch {
      techStack = "Unknown";
    }
  }

  const userMessage = [
    `## Project`,
    `Tech stack: ${techStack}`,
    `Path: ${repoPath}`,
    ``,
    `## Audit Domains (${allDomains.length})`,
    ...domainSummaries,
  ].join("\n");

  const engine = usage?.engine ?? (await resolveAuditBackend()).engine;
  const keySource: KeySource = usage?.keySource ?? "managed";
  const engineModel = usage?.engineModel ?? null;
  const keyConfig = await resolveDetectionKey(projectId, engine, keySource);

  const response = await sendPlainPrompt(engine, PHASE_DETECTOR_SYSTEM, userMessage, {
    repoPath,
    cliTimeoutMs: PHASE_DETECT_TIMEOUT_MS,
    apiTimeoutMs: PHASE_DETECT_TIMEOUT_MS,
    cliMaxTurns: 1,
    engineModel,
    keyConfig,
    signal: usage?.signal,
  });

  // Only a platform-paid detection goes on the ledger: a CLI or BYOK call
  // spends nothing of the platform's. The resolved key decides, not the
  // caller's key source: a non-Anthropic engine always spends the platform key.
  if (usage?.userId && isPlatformBilledEngine(engine) && keyConfig.source === "managed") {
    const { costUsdOverride, pricingFallback } = await resolveUsageCostOverride({
      viaCli: false,
      keySource: keyConfig.source,
      engine,
      requestedModel: engineModel ?? undefined,
      responseModel: response.model,
      fallbackModel: defaultOpenRouterModelId(),
      inputTokens: response.inputTokens,
      outputTokens: response.outputTokens,
    });
    await recordUsage({
      userId: usage.userId,
      projectId,
      auditRunId: usage.auditRunId,
      model: response.model,
      kind: "PHASE_DETECT",
      inputTokens: response.inputTokens,
      outputTokens: response.outputTokens,
      cacheReadTokens: response.cacheReadInputTokens,
      cacheCreationTokens: response.cacheCreationInputTokens,
      costUsdOverride,
      ...(pricingFallback ? { metadata: { pricingFallback: true } } : {}),
    });
  }

  // Parse the JSON response
  const content = response.content.trim();
  // Strip code fences if present
  const jsonStr = content.replace(/^```(?:json)?\s*\n?/, "").replace(/\n?```\s*$/, "");

  let phases: string[][];
  try {
    phases = JSON.parse(jsonStr);
  } catch {
    log.error("[PhaseDetector] Failed to parse response", { content: content.slice(0, 500) });
    throw new Error("Failed to parse phase detection response");
  }

  // Validate: every domain must appear exactly once
  const seen = new Set<string>();
  for (const phase of phases) {
    for (const domain of phase) {
      if (!allDomains.includes(domain as AuditDomain)) {
        throw new Error(`Unknown domain in response: ${domain}`);
      }
      if (seen.has(domain)) {
        throw new Error(`Duplicate domain in response: ${domain}`);
      }
      seen.add(domain);
    }
  }
  // Add missing domains to the last phase
  const missing = allDomains.filter((d) => !seen.has(d));
  if (missing.length > 0) {
    phases.push(missing);
  }

  const result: DetectedPhases = {
    phases: phases as AuditDomain[][],
    detectedAt: new Date().toISOString(),
  };

  // Save to project config
  const project = await prisma.project.findFirst({ where: { id: projectId } });
  const existingConfig = parseProjectConfig(project?.config);
  await prisma.project.update({
    where: { id: projectId },
    data: {
      config: JSON.parse(JSON.stringify({ ...existingConfig, auditPhases: result })),
    },
  });

  log.info("[PhaseDetector] Phases detected", {
    projectId,
    phaseCount: result.phases.length,
    phases: result.phases.map((p) => p.join(",")),
  });

  return result;
}
