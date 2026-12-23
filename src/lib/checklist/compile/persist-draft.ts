/**
 * The DRAFT checklist version on disk.
 *
 * Write order, so a crashed compile can resume:
 *   1. the `ChecklistVersion` DRAFT row, `compileSummary = null`,
 *      `version = max + 1`;
 *   2. the items one by one as they finish (upsert on `(versionId, checkKey)`);
 *      on a recompile, the base items outside the scope are copied first,
 *      unchanged, with their deviations, in one transaction;
 *   3. `compileSummary` + `compileCostUsd` last: a non-null summary means done.
 * Every text that can hold client code was redacted by the compiler before it
 * reaches this module.
 */
import { Prisma, type AuditEngine, type ChecklistItem } from "@/generated/prisma";
import { prisma } from "@/lib/prisma";

import type { ChecklistTrigger, CodeRefKind, CompileSummary } from "../types";
import type { CompiledItemDraft } from "./compile";

/** A project holds at most a few hundred items per version. */
const MAX_ITEMS_PER_VERSION = 2_000;
const MAX_DEVIATIONS_PER_VERSION = 5_000;

export class ChecklistDraftError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChecklistDraftError";
  }
}

export type DraftVersionRow = {
  id: string;
  projectId: string;
  version: number;
  catalogVersion: number;
  baseVersionId: string | null;
  trigger: string;
  triggerScope: string[];
  compileCostUsd: Prisma.Decimal;
};

const DRAFT_SELECT = {
  id: true,
  projectId: true,
  version: true,
  catalogVersion: true,
  baseVersionId: true,
  trigger: true,
  triggerScope: true,
  compileCostUsd: true,
} as const;

export async function createDraftVersion(input: {
  projectId: string;
  catalogVersion: number;
  baseVersionId: string | null;
  trigger: ChecklistTrigger;
  triggerScope: string[];
  codeRef: string;
  codeRefKind: CodeRefKind;
  compileEngine: AuditEngine;
  compileModel: string | null;
}): Promise<DraftVersionRow> {
  return prisma.$transaction(async (tx) => {
    // Every row counts, soft-deleted too: (projectId, version) is unique over all.
    const last = await tx.checklistVersion.aggregate({
      where: { projectId: input.projectId },
      _max: { version: true },
    });
    return tx.checklistVersion.create({
      data: {
        projectId: input.projectId,
        version: (last._max.version ?? 0) + 1,
        status: "DRAFT",
        catalogVersion: input.catalogVersion,
        baseVersionId: input.baseVersionId,
        trigger: input.trigger,
        triggerScope: input.triggerScope,
        codeRef: input.codeRef,
        codeRefKind: input.codeRefKind,
        compileEngine: input.compileEngine,
        compileModel: input.compileModel,
      },
      select: DRAFT_SELECT,
    });
  });
}

/** The DRAFT to resume: live, still DRAFT, summary not written yet. */
export async function loadResumableDraft(versionId: string, projectId: string): Promise<DraftVersionRow> {
  const row = await prisma.checklistVersion.findFirst({
    where: { id: versionId, projectId, deletedAt: null },
    select: { ...DRAFT_SELECT, status: true, compileSummary: true },
  });
  if (!row) throw new ChecklistDraftError(`Checklist version ${versionId} not found on project ${projectId}`);
  if (row.status !== "DRAFT" || row.compileSummary !== null) {
    throw new ChecklistDraftError(
      `Checklist version ${versionId} is not a DRAFT in compilation (status ${row.status}, summary ${row.compileSummary === null ? "null" : "set"})`
    );
  }
  return {
    id: row.id,
    projectId: row.projectId,
    version: row.version,
    catalogVersion: row.catalogVersion,
    baseVersionId: row.baseVersionId,
    trigger: row.trigger,
    triggerScope: row.triggerScope,
    compileCostUsd: row.compileCostUsd,
  };
}

/** A resumed draft that has no item yet adopts the current code ref and engine. */
export async function refreshDraftOrigin(
  versionId: string,
  data: { codeRef: string; codeRefKind: CodeRefKind; compileEngine: AuditEngine; compileModel: string | null }
): Promise<void> {
  const updated = await prisma.checklistVersion.updateMany({
    where: { id: versionId, status: "DRAFT", compileSummary: { equals: Prisma.DbNull }, deletedAt: null },
    data,
  });
  if (updated.count !== 1) throw new ChecklistDraftError(`Checklist version ${versionId} is no longer a DRAFT in compilation`);
}

export async function findApprovedVersionId(projectId: string): Promise<string | null> {
  const row = await prisma.checklistVersion.findFirst({
    where: { projectId, status: "APPROVED", deletedAt: null },
    select: { id: true },
  });
  return row?.id ?? null;
}

export async function loadVersionMeta(versionId: string): Promise<{ id: string; catalogVersion: number } | null> {
  return prisma.checklistVersion.findFirst({
    where: { id: versionId, deletedAt: null },
    select: { id: true, catalogVersion: true },
  });
}

export async function loadVersionItems(versionId: string): Promise<ChecklistItem[]> {
  return prisma.checklistItem.findMany({
    where: { versionId },
    orderBy: [{ position: "asc" }, { checkKey: "asc" }],
    take: MAX_ITEMS_PER_VERSION,
  });
}

/** Upsert on `(versionId, checkKey)`: a replayed item overwrites itself, never duplicates. */
export async function writeDraftItem(versionId: string, draft: CompiledItemDraft): Promise<void> {
  const data = itemData(draft);
  await prisma.checklistItem.upsert({
    where: { versionId_checkKey: { versionId, checkKey: draft.checkKey } },
    create: { ...data, versionId },
    update: data,
  });
}

/**
 * Copies base items (all but `skipCheckKeys`) into the draft, unchanged —
 * same content hash, same `enabled` — with their deviations. One transaction:
 * a crash leaves either all the copies or none.
 */
export async function copyBaseItems(input: {
  baseVersionId: string;
  versionId: string;
  skipCheckKeys: Set<string>;
}): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const items = await tx.checklistItem.findMany({
      where: { versionId: input.baseVersionId },
      orderBy: { position: "asc" },
      take: MAX_ITEMS_PER_VERSION,
    });
    const deviations = await tx.checklistDeviation.findMany({
      where: { versionId: input.baseVersionId },
      orderBy: { createdAt: "asc" },
      take: MAX_DEVIATIONS_PER_VERSION,
    });
    for (const item of items) {
      if (input.skipCheckKeys.has(item.checkKey)) continue;
      const copy = await tx.checklistItem.create({
        data: {
          versionId: input.versionId,
          checkKey: item.checkKey,
          origin: item.origin,
          catalogId: item.catalogId,
          catalogVersion: item.catalogVersion,
          domain: item.domain,
          intent: item.intent,
          criterion: item.criterion,
          severity: item.severity,
          class: item.class,
          standardRefs: item.standardRefs,
          sourceCitation: jsonOrDbNull(item.sourceCitation),
          ruleYaml: item.ruleYaml,
          inventoryRuleId: item.inventoryRuleId,
          violationRuleId: item.violationRuleId,
          question: item.question,
          elementSource: item.elementSource as Prisma.InputJsonValue,
          testCases: jsonOrDbNull(item.testCases),
          compileOutcome: item.compileOutcome,
          compileAttempts: item.compileAttempts,
          compileFlags: item.compileFlags,
          trialResult: jsonOrDbNull(item.trialResult),
          enabled: item.enabled,
          contentHash: item.contentHash,
          position: item.position,
        },
        select: { id: true },
      });
      const own = deviations.filter((deviation) => deviation.itemId === item.id);
      if (own.length > 0) {
        await tx.checklistDeviation.createMany({
          data: own.map((deviation) => ({
            versionId: input.versionId,
            itemId: copy.id,
            kind: deviation.kind,
            reason: deviation.reason,
            fromValue: jsonOrDbNull(deviation.fromValue),
            toValue: jsonOrDbNull(deviation.toValue),
            expiresAt: deviation.expiresAt,
            createdByUserId: deviation.createdByUserId,
            createdAt: deviation.createdAt,
          })),
        });
      }
    }
  });
}

/** Last write: the summary marks the compile as finished. */
export async function finalizeDraftVersion(versionId: string, summary: CompileSummary, costUsd: Prisma.Decimal): Promise<void> {
  const updated = await prisma.checklistVersion.updateMany({
    where: { id: versionId, status: "DRAFT", compileSummary: { equals: Prisma.DbNull }, deletedAt: null },
    data: { compileSummary: summary as unknown as Prisma.InputJsonValue, compileCostUsd: costUsd },
  });
  if (updated.count !== 1) throw new ChecklistDraftError(`Checklist version ${versionId} is no longer a DRAFT in compilation`);
}

function itemData(draft: CompiledItemDraft): Omit<Prisma.ChecklistItemUncheckedCreateInput, "versionId"> {
  return {
    checkKey: draft.checkKey,
    origin: draft.origin,
    catalogId: draft.catalogId,
    catalogVersion: draft.catalogVersion,
    domain: draft.domain,
    intent: draft.intent,
    criterion: draft.criterion,
    severity: draft.severity,
    class: draft.class,
    standardRefs: draft.standardRefs,
    sourceCitation: draft.sourceCitation ?? Prisma.DbNull,
    ruleYaml: draft.ruleYaml,
    inventoryRuleId: draft.inventoryRuleId,
    violationRuleId: draft.violationRuleId,
    question: draft.question,
    elementSource: draft.elementSource as unknown as Prisma.InputJsonValue,
    testCases: draft.testCases as unknown as Prisma.InputJsonValue,
    compileOutcome: draft.compileOutcome,
    compileAttempts: draft.compileAttempts,
    compileFlags: draft.compileFlags,
    trialResult: draft.trialResult ? (draft.trialResult as unknown as Prisma.InputJsonValue) : Prisma.DbNull,
    enabled: draft.enabled,
    contentHash: draft.contentHash,
    position: draft.position,
  };
}

function jsonOrDbNull(value: Prisma.JsonValue): Prisma.InputJsonValue | typeof Prisma.DbNull {
  return value === null ? Prisma.DbNull : (value as Prisma.InputJsonValue);
}
