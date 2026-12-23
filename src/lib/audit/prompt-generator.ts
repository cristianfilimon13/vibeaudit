import { prisma } from "@/lib/prisma";
import type { ClaudeResponse } from "./claude-client";
import { buildContext, createContextSession } from "./context-builder";
import { log } from "@/lib/logger";
import { AuditDomain, type Prisma } from "@/generated/prisma";
import { recordUsage, type ApiUsageKind } from "@/lib/usage/record";
import { assertWithinCap, estimateJobCost } from "@/lib/usage/enforce";
import { P90_TOKENS } from "@/lib/usage/pricing";
import {
  auditPromptBody,
  configuredAuditPrompt,
  prepareAuditPromptContent,
  sanitizeAuditPromptContent,
} from "./prompt-sanitizer";
import { resolveAuditBackend, type AuditEngine, type KeySource } from "./backend";
import {
  isAnthropicKeyEngine,
  isOpenRouterEngine,
  isPlatformBilledEngine,
  resolvePromptGenConcurrency,
} from "./engine-helpers";
import { resolveClaudeKeyForRun, type ClaudeKeyConfig } from "./anthropic-key";
import { sendPlainPrompt } from "./engine-dispatch";
import { defaultOpenRouterModelId } from "./openrouter-models";
import { computeOpenRouterCost } from "./openrouter-pricing";
import { resolveUsageCostOverride } from "./refinement/reviewer/client";
import { runBoundedPool } from "./bounded-pool";
import { AuditCanceledError, rethrowIfCanceled } from "./cancellation";
import { validateEnv } from "@/lib/env";

export interface GenerationResult {
  succeeded: number;
  failed: number;
  errors: Partial<Record<AuditDomain, string>>;
}

const PROMPT_GENERATOR_SYSTEM = `You are an expert code auditor tasked with generating a project-specific audit prompt that is prioritized by severity and bounded, not comprehensive.

Using the meta-template instructions provided and the actual project code supplied, generate a complete audit prompt for the specified domain. The generated prompt must:

1. Be 400-1100 lines long
2. Include a detailed role definition specific to the domain (how the expert thinks, what they focus on)
3. Include numbered audit sections with concrete bash commands tailored to this specific project's tech stack, preserving the meta-template's \`[tag: X]\` sub-domain label on each numbered section exactly — the auditor will reference these exact section titles in its mandatory Coverage section at audit time. Do not merge, rename, or drop numbered sections.
4. Include fine-grained severity rules (what makes a finding CRITICAL vs HIGH vs MEDIUM vs LOW)
5. Do NOT include an Output Format section. The canonical output format (YAML frontmatter, Category field with the domain's allowed sub-domain tags, mandatory Coverage section, finding fields) is appended automatically after generation — do not restate or duplicate it.
6. Write the entire generated prompt in English
7. Reference specific files, patterns, and technology choices found in this project
8. Group repeated instances of the same root cause into one finding with a clear scope and evidence list
9. Exclude any workflow wrapper text such as usage instructions, "copy this into Claude Code", output path examples, or instructions to write/save files

CRITICAL RULES:
- Do NOT execute any commands, do NOT read files, do NOT use tools. All the code context you need is in this message.
- Your FIRST character of output must be "#". Start directly with the markdown heading of the prompt.
- No thinking out loud, no "Let me...", no "Here's the...", no preamble of any kind.
- Do NOT wrap the output in code fences (\`\`\`). Output raw markdown directly.
- The generated prompt MUST NOT restate the mandatory output format — it is appended automatically after generation.
- The generated prompt MUST NOT ask the auditor to compare against previous audit runs. Historical comparison is handled by the application UI.`;

const PROMPT_RESHAPE_SYSTEM = `You are an expert code auditor. You have been given an existing audit prompt written by the user and the actual source code of the project to audit.

Your job is to ADAPT this prompt to be project-specific. You must:

1. Keep the user's original structure, sections, and intent intact, including any \`[tag: X]\` sub-domain labels on numbered sections — the auditor will reference these exact section titles in its mandatory Coverage section at audit time
2. Add concrete bash commands tailored to this specific project's tech stack and file structure
3. Add references to specific files, patterns, and technology choices found in this project
4. Adjust severity rules to match the project's context (e.g. if it's a payment app, security findings are more critical)
5. Do NOT include an Output Format section. The canonical output format (YAML frontmatter, Category field with the domain's allowed sub-domain tags, mandatory Coverage section, finding fields) is appended automatically after reshaping — do not restate or duplicate it.
6. Write the entire adapted prompt in English
7. Keep the prompt between 400-1100 lines
8. Group repeated instances of the same root cause into one finding with a clear scope and evidence list
9. Remove usage instructions, "copy this into Claude Code", output path examples, and instructions to write/save files

Do NOT rewrite the prompt from scratch. Reshape it — preserve the user's audit intent and priorities while making it project-aware.

CRITICAL RULES:
- Do NOT execute any commands, do NOT read files, do NOT use tools. All the code context you need is in this message.
- Your FIRST character of output must be "#". Start directly with the markdown heading of the prompt.
- No thinking out loud, no "Let me...", no "Here's the...", no preamble of any kind.
- Do NOT wrap the output in code fences (\`\`\`). Output raw markdown directly.
- The adapted prompt MUST NOT restate the mandatory output format — it is appended automatically after reshaping.
- The adapted prompt MUST NOT ask the auditor to compare against previous audit runs. Historical comparison is handled by the application UI.`;

/** Leave code examples intact when removing a model's preamble. */
function cleanPromptOutput(raw: string, domain: AuditDomain): string {
  const content = sanitizeAuditPromptContent(raw);
  const first = /^(?:#| {0,3}(?:`{3,}|~{3,}))/m.exec(content);
  // A fence can introduce an example after a headingless list of checks.
  return prepareAuditPromptContent(first?.[0] === "#" ? content.slice(first.index) : content, domain);
}

/** Append output format suffix to all existing generated prompts that don't have it */
export async function patchOutputFormatSuffix(projectId: string): Promise<number> {
  const configs = await prisma.projectPromptConfig.findMany({
    where: {
      projectId,
      adaptedContent: { not: null },
    },
    select: {
      id: true,
      adaptedContent: true,
      auditPrompt: { select: { domain: true } },
    },
  });

  let patched = 0;
  for (const config of configs) {
    if (!config.adaptedContent) continue;

    const nextContent = prepareAuditPromptContent(config.adaptedContent, config.auditPrompt.domain);

    if (nextContent !== config.adaptedContent.trim()) {
      await prisma.projectPromptConfig.update({
        where: { id: config.id },
        data: {
          adaptedContent: nextContent,
          updatedAt: new Date(),
        },
      });
      patched++;
    }
  }

  log.info("[PromptGenerator] Patched output format suffix", {
    projectId,
    patched,
    total: configs.length,
  });

  return patched;
}

// Prompt generation needs project structure, not every line of code
const PROMPT_GEN_MAX_CONTEXT = 50_000;

export interface PromptGenerationProgress {
  completed: number;
  total: number;
  currentDomain: string | null;
}

/**
 * The engine a generation runs on. A job tied to a run passes the run's engine,
 * model and key source; other callers pass an engine or nothing, and the rest
 * is derived from the instance and the project.
 */
interface PromptGenerationOptions {
  engine?: string | null;
  engineModel?: string | null;
  keySource?: KeySource;
}

interface GenerationBilling {
  engine: AuditEngine;
  engineModel: string | null;
  keySource: KeySource;
  keyConfig: ClaudeKeyConfig;
  /** The platform pays for the call: the cap applies and the call goes on the ledger. */
  platformBilled: boolean;
}

// Per-call timeouts of prompt generation. The CLI engines spawn a process and
// read the checkout, so they get more time than an API call.
const PROMPT_GEN_CLI_TIMEOUT_MS = 900_000;
const PROMPT_GEN_API_TIMEOUT_MS = 120_000;
const PROMPT_GEN_CLI_MAX_TURNS = 10;

async function resolveGenerationBilling(
  project: { id: string; userId: string; useByok: boolean },
  options: PromptGenerationOptions | undefined
): Promise<GenerationBilling> {
  // A run's key source wins over the project's flag here too: a BYOK run brings
  // the user's key whatever the flag says now.
  const { engine } = await resolveAuditBackend(options?.engine, {
    allowMissingApiKey: options?.keySource ? options.keySource === "byok" : project.useByok,
  });
  // The launch gate's rule: only the Anthropic engines have BYOK. A run's own
  // key source wins over the project's flag, which can change after launch.
  const keySource: KeySource =
    options?.keySource ?? (isAnthropicKeyEngine(engine) && project.useByok ? "byok" : "managed");
  const keyConfig: ClaudeKeyConfig = isAnthropicKeyEngine(engine)
    ? await resolveClaudeKeyForRun({ keySource: options?.keySource ?? null, project })
    : { source: "managed" };
  return {
    engine,
    engineModel: options?.engineModel ?? null,
    keySource,
    keyConfig,
    platformBilled: isPlatformBilledEngine(engine) && keySource === "managed",
  };
}

/** Estimated cost of one generated prompt, at the prices of the engine that runs it. */
async function estimatePromptGenItemCost(billing: GenerationBilling): Promise<Prisma.Decimal> {
  if (isOpenRouterEngine(billing.engine)) {
    return computeOpenRouterCost(
      billing.engineModel ?? defaultOpenRouterModelId(),
      P90_TOKENS.PROMPT_GENERATION.input,
      P90_TOKENS.PROMPT_GENERATION.output
    );
  }
  return estimateJobCost("PROMPT_GEN_ONE");
}

function sendGenerationPrompt(
  billing: GenerationBilling,
  systemPrompt: string,
  userMessage: string,
  repoPath: string,
  signal?: AbortSignal
): Promise<ClaudeResponse> {
  return sendPlainPrompt(billing.engine, systemPrompt, userMessage, {
    repoPath,
    cliTimeoutMs: PROMPT_GEN_CLI_TIMEOUT_MS,
    apiTimeoutMs: PROMPT_GEN_API_TIMEOUT_MS,
    cliMaxTurns: PROMPT_GEN_CLI_MAX_TURNS,
    engineModel: billing.engineModel,
    keyConfig: billing.keyConfig,
    signal,
  });
}

interface GenerationUsage {
  userId: string;
  projectId: string;
  kind: ApiUsageKind;
}

/** Ledger row of one generated prompt. Only a platform-paid call has one. */
async function recordGenerationUsage(
  billing: GenerationBilling,
  usage: GenerationUsage,
  response: ClaudeResponse,
  lostWork: boolean
): Promise<void> {
  if (!billing.platformBilled) return;
  // A platform-paid call is never a CLI call: the CLI engines are not platform billed.
  const { costUsdOverride, pricingFallback } = await resolveUsageCostOverride({
    viaCli: false,
    keySource: billing.keySource,
    engine: billing.engine,
    requestedModel: billing.engineModel ?? undefined,
    responseModel: response.model,
    fallbackModel: defaultOpenRouterModelId(),
    inputTokens: response.inputTokens,
    outputTokens: response.outputTokens,
  });
  await recordUsage({
    userId: usage.userId,
    projectId: usage.projectId,
    model: response.model,
    kind: usage.kind,
    inputTokens: response.inputTokens,
    outputTokens: response.outputTokens,
    cacheReadTokens: response.cacheReadInputTokens,
    cacheCreationTokens: response.cacheCreationInputTokens,
    costUsdOverride,
    ...((pricingFallback || lostWork) && {
      metadata: {
        ...(pricingFallback && { pricingFallback: true }),
        ...(lostWork && { lostWork: true }),
      },
    }),
  });
}

/**
 * Stores the prompt of a paid answer, then records the call. The row comes last
 * because only then the outcome is known: an answer that holds no check, an
 * abort or a failed write is lost work, and the stored prompt stays. The signal
 * carries the lock on the working copy, so no `await` separates its check from
 * the write.
 */
async function storeGeneratedPrompt(
  billing: GenerationBilling,
  usage: GenerationUsage,
  response: ClaudeResponse,
  prompt: { id: string; domain: AuditDomain },
  signal: AbortSignal | undefined
): Promise<void> {
  let stored = false;
  try {
    signal?.throwIfAborted();
    const adaptedContent = cleanPromptOutput(response.content, prompt.domain);
    if (auditPromptBody(adaptedContent, prompt.domain) === "") {
      throw new Error("The model returned an empty prompt");
    }
    // Upsert adaptedContent only — never touch userContent
    await prisma.projectPromptConfig.upsert({
      where: {
        projectId_auditPromptId: {
          projectId: usage.projectId,
          auditPromptId: prompt.id,
        },
      },
      update: {
        adaptedContent,
        updatedAt: new Date(),
      },
      create: {
        projectId: usage.projectId,
        auditPromptId: prompt.id,
        adaptedContent,
      },
    });
    stored = true;
  } finally {
    // The ledger write never throws, so an error above is the one that propagates.
    await recordGenerationUsage(billing, usage, response, !stored);
  }
}

export async function generateSinglePrompt(
  projectId: string,
  repoPath: string,
  branch: string,
  domain: AuditDomain,
  options?: { engine?: string | null; engineModel?: string | null; keySource?: KeySource; signal?: AbortSignal }
): Promise<void> {
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: { id: true, userId: true, useByok: true },
  });
  if (!project) throw new Error(`Project ${projectId} not found`);

  const prompt = await prisma.auditPrompt.findFirst({
    where: { domain, active: true },
    include: {
      promptConfigs: {
        where: { projectId },
        select: { userContent: true },
      },
    },
  });

  if (!prompt) throw new Error(`No active audit prompt for domain ${domain}`);

  const billing = await resolveGenerationBilling(project, options);
  if (billing.platformBilled) {
    const capCheck = await assertWithinCap({
      projectId,
      estimatedCost: await estimatePromptGenItemCost(billing),
    });
    if (!capCheck.ok) {
      log.warn("[PromptGenerator] Single domain generation refused by the cap", {
        projectId,
        domain,
        currentSpend: capCheck.currentSpend.toString(),
        effectiveCap: capCheck.effectiveCap.toString(),
        projected: capCheck.projected.toString(),
      });
      throw new Error("Project cap exceeded — prompt not generated");
    }
  }

  // The base is the owner's prompt, else the seed. Never the last generated
  // prompt: a model wrote it from the repository, so it is not trusted as input.
  const userPrompt = auditPromptBody(prompt.promptConfigs[0]?.userContent, prompt.domain);
  const session = createContextSession();
  const context = await buildContext(repoPath, prompt.domain, branch, {
    maxChars: PROMPT_GEN_MAX_CONTEXT,
    session,
    signal: options?.signal,
  });

  let systemPrompt: string;
  let userMessage: string;
  let usageKind: ApiUsageKind;

  if (userPrompt) {
    systemPrompt = PROMPT_RESHAPE_SYSTEM;
    userMessage = [
      `## Existing audit prompt for ${prompt.domain} domain\n`,
      userPrompt,
      `\n\n## Project Code\n`,
      context,
    ].join("\n");
    usageKind = "PROMPT_ADAPTATION";
  } else {
    systemPrompt = PROMPT_GENERATOR_SYSTEM;
    userMessage = [
      `## Meta-template for ${prompt.domain} domain\n`,
      prompt.content,
      `\n\n## Project Code\n`,
      context,
    ].join("\n");
    usageKind = "PROMPT_GENERATION";
  }

  const response = await sendGenerationPrompt(billing, systemPrompt, userMessage, repoPath, options?.signal);
  await storeGeneratedPrompt(
    billing,
    { userId: project.userId, projectId, kind: usageKind },
    response,
    prompt,
    options?.signal
  );

  log.info("[PromptGenerator] Single domain generated", {
    projectId,
    domain,
    tokensUsed: response.tokensUsed,
    durationMs: response.durationMs,
  });
}

export async function generateProjectPrompts(
  projectId: string,
  repoPath: string,
  branch: string,
  onProgress?: (progress: PromptGenerationProgress) => void,
  options?: {
    engine?: string | null;
    engineModel?: string | null;
    keySource?: KeySource;
    /** Aborts on a cancel: the call in flight stops and no further domain starts. */
    signal?: AbortSignal;
  }
): Promise<GenerationResult> {
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: { id: true, userId: true, useByok: true },
  });
  if (!project) throw new Error(`Project ${projectId} not found`);

  const prompts = await prisma.auditPrompt.findMany({
    where: { active: true },
    orderBy: { domain: "asc" },
    take: 50,
    include: {
      promptConfigs: {
        where: { projectId },
        select: { userContent: true },
      },
    },
  });

  log.info("[PromptGenerator] Starting prompt generation", {
    projectId,
    promptCount: prompts.length,
  });

  let succeeded = 0;
  let failed = 0;
  let aborted = false;
  const errors: Partial<Record<AuditDomain, string>> = {};
  const billing = await resolveGenerationBilling(project, options);
  // One estimate per item, at the prices of the engine that runs it. Only a
  // platform-paid generation is capped.
  const itemCost = billing.platformBilled ? await estimatePromptGenItemCost(billing) : null;
  const session = createContextSession();
  const signal = options?.signal;

  // Process each prompt independently. CLI engines stay serial (concurrency
  // 1); API/SDK engines run up to PROMPT_GEN_CONCURRENCY at once via runBoundedPool.
  // The shared `session` is concurrency-safe by design (concurrent
  // callers await the same in-flight checkout promise). The `aborted` flag is checked
  // at the top of each item so, once a cap check trips it, pending pool slots no-op.
  const processPrompt = async (prompt: (typeof prompts)[number]): Promise<void> => {
    if (aborted) return;
    // A cancel starts no further domain. The prompts already generated stay.
    if (signal?.aborted) throw new AuditCanceledError();

    onProgress?.({
      completed: succeeded + failed,
      total: prompts.length,
      currentDomain: prompt.domain,
    });

    // Per-item cap check (platform-paid calls only — CLI and BYOK don't consume the
    // platform's credit). Runs before the call is admitted; tripping it aborts
    // remaining slots, not just this one.
    //
    // SOFT-OVERSHOOT NOTE: under runBoundedPool the cap is a soft bound, not a
    // hard ceiling. Up to `concurrency` items can pass this check against the same
    // stale spend snapshot before any of their costs are recorded, so the cap can be
    // exceeded by at most `concurrency × itemCost` (one in-flight item per slot). This
    // is acceptable by design — itemCost (one prompt) is small and PROMPT_GEN_CONCURRENCY
    // is low. For a HARD bound, set PROMPT_GEN_CONCURRENCY=1: the serial path admits one
    // item at a time, so each cap check sees the prior item's recorded spend. Do not try
    // to make the pooled path hard — serialising admission would defeat the concurrency.
    if (itemCost) {
      const capCheck = await assertWithinCap({
        projectId,
        estimatedCost: itemCost,
      });
      if (!capCheck.ok) {
        aborted = true;
        log.warn("[PromptGenerator] Generation aborted mid-run due to cap", {
          projectId,
          domain: prompt.domain,
          currentSpend: capCheck.currentSpend.toString(),
          effectiveCap: capCheck.effectiveCap.toString(),
          projected: capCheck.projected.toString(),
        });
        errors[prompt.domain] = "Project cap exceeded — remaining prompts skipped";
        return;
      }
    }

    try {
      // Same base as `generateSinglePrompt`: never the last generated prompt.
      const userPrompt = auditPromptBody(prompt.promptConfigs[0]?.userContent, prompt.domain);
      const context = await buildContext(repoPath, prompt.domain, branch, {
        maxChars: PROMPT_GEN_MAX_CONTEXT,
        session,
        signal,
      });

      let systemPrompt: string;
      let userMessage: string;
      let usageKind: ApiUsageKind;

      if (userPrompt) {
        // Reshape: adapt the owner's prompt to the current code
        systemPrompt = PROMPT_RESHAPE_SYSTEM;
        userMessage = [
          `## Existing audit prompt for ${prompt.domain} domain\n`,
          userPrompt,
          `\n\n## Project Code\n`,
          context,
        ].join("\n");
        usageKind = "PROMPT_ADAPTATION";
      } else {
        // Generate from scratch: use meta-template
        systemPrompt = PROMPT_GENERATOR_SYSTEM;
        userMessage = [
          `## Meta-template for ${prompt.domain} domain\n`,
          prompt.content,
          `\n\n## Project Code\n`,
          context,
        ].join("\n");
        usageKind = "PROMPT_GENERATION";
      }

      const response = await sendGenerationPrompt(
        billing,
        systemPrompt,
        userMessage,
        repoPath,
        signal
      );
      await storeGeneratedPrompt(
        billing,
        { userId: project.userId, projectId, kind: usageKind },
        response,
        prompt,
        signal
      );

      succeeded++;
      log.info("[PromptGenerator] Domain generated", {
        projectId,
        domain: prompt.domain,
        tokensUsed: response.tokensUsed,
        durationMs: response.durationMs,
      });
    } catch (error) {
      // A cancel is not a failed domain: it ends the whole generation.
      rethrowIfCanceled(error, signal);
      failed++;
      const message = error instanceof Error ? error.message : String(error);
      errors[prompt.domain] = message;
      log.error("[PromptGenerator] Domain generation failed", {
        projectId,
        domain: prompt.domain,
        error: message,
      });
      // Continue with next domain — don't fail the whole generation
    }
  };

  const concurrency = resolvePromptGenConcurrency(
    billing.engine,
    validateEnv().PROMPT_GEN_CONCURRENCY
  );
  if (concurrency <= 1) {
    // Serial path (CLI engines): preserve the original break-on-abort semantics.
    for (const prompt of prompts) {
      if (aborted) break;
      await processPrompt(prompt);
    }
  } else {
    await runBoundedPool(prompts, concurrency, processPrompt);
  }

  onProgress?.({ completed: succeeded + failed, total: prompts.length, currentDomain: null });

  log.info("[PromptGenerator] Generation complete", {
    projectId,
    succeeded,
    failed,
    aborted,
  });

  if (aborted) {
    throw new Error(
      "Project cap exceeded — prompt generation stopped mid-run"
    );
  }

  return { succeeded, failed, errors };
}

/**
 * Coverage check — does this project need a prompt regen
 * before its next run? Replaces the old `promptGenerationStatus === "COMPLETED"`
 * gate (`Project.promptGenerationStatus`), which latches COMPLETED from
 * whichever generation last ran and never re-fires when the set of
 * `active: true` prompts changes — the project's `ProjectPromptConfig` rows
 * stay pinned to the old `AuditPromptId`s, so the newly active prompts would
 * silently fall back to their raw meta-template.
 *
 * True when at least one `active: true` AuditPrompt has no
 * ProjectPromptConfig for this project carrying `userContent` or
 * `adaptedContent`. `generateProjectPrompts` already iterates `active: true`
 * only, so it regenerates exactly the domains this reports as missing —
 * the orphaned configs for now-inactive domains are left alone (history).
 */
export async function projectNeedsPromptGeneration(
  projectId: string
): Promise<boolean> {
  return (await countMissingPromptDomains(projectId)) > 0;
}

/**
 * How many `active: true` domains this project has no usable prompt for —
 * the same coverage rule as `projectNeedsPromptGeneration`, as a count.
 *
 * The one-time regen estimate must scale with how many domains are actually
 * missing, not with the full active set. Both live here so the rule has a
 * single definition: a boolean that disagreed with its own count would send
 * a run to `PREPARING_PROMPTS` while quoting it as free.
 */
export async function countMissingPromptDomains(
  projectId: string
): Promise<number> {
  const activePrompts = await prisma.auditPrompt.findMany({
    where: { active: true },
    select: {
      domain: true,
      promptConfigs: {
        where: { projectId },
        select: { userContent: true, adaptedContent: true },
      },
    },
    take: 50,
  });

  return activePrompts.filter((prompt) => {
    const config = prompt.promptConfigs[0];
    return !config || !configuredAuditPrompt(config, prompt.domain);
  }).length;
}
