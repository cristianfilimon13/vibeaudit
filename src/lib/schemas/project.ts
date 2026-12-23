import { z } from "zod";

import { engineChoiceFields, refineEngineChoice } from "@/lib/schemas/engine-choice";

export const GITHUB_URL_REGEX = /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+?(\.git)?$/i;
export const BRANCH_SAFE_REGEX = /^(?!-)(?!\/)(?!.*\.\.)[A-Za-z0-9._\-\/]+$/;

export const repoTypeEnum = z.enum(["filesystem", "github_pat", "github_app"]);
export type RepoType = z.infer<typeof repoTypeEnum>;

// Repository provisioning lifecycle. The labels match the Prisma
// `RepoStatus` enum verbatim.
export const repoStatusEnum = z.enum([
  "PENDING",
  "CLONING",
  "INDEXING",
  "READY",
  "READY_NO_GRAPH",
  "FAILED",
]);
export type RepoStatus = z.infer<typeof repoStatusEnum>;

// Per-project prompt-generation lifecycle. The labels match the Prisma
// `PromptGenerationStatus` enum verbatim. Nullable in the DB.
export const promptGenerationStatusEnum = z.enum([
  "PENDING",
  "GENERATING",
  "COMPLETED",
  "FAILED",
]);
export type PromptGenerationStatus = z.infer<typeof promptGenerationStatusEnum>;

export function isGithubRepoType(repoType: string | null | undefined): boolean {
  return repoType === "github_pat" || repoType === "github_app";
}

/**
 * The format rules of `git check-ref-format --branch` on top of `BRANCH_SAFE_REGEX`,
 * which already refuses `..`, `@{`, a leading `-` or `/` and unsafe characters.
 * Without them, a name git refuses is saved and the run fails later, at the clone.
 * Git also reserves the exact name `HEAD`.
 */
export function isValidGitBranchName(name: string): boolean {
  if (name === "HEAD" || !BRANCH_SAFE_REGEX.test(name) || name.endsWith(".")) return false;
  // An empty component is a `//` or a `/` at the end.
  return name
    .split("/")
    .every((part) => part !== "" && !part.startsWith(".") && !part.endsWith(".lock"));
}

/**
 * Why `repoPath` does not fit the source type, or null when it fits. Only a
 * GitHub type has a rule here: a filesystem path is checked against the disk.
 */
export function repoPathIssue(
  repoType: z.infer<typeof repoTypeEnum>,
  repoPath: string
): string | null {
  if (!isGithubRepoType(repoType) || GITHUB_URL_REGEX.test(repoPath)) return null;
  return "Must be a GitHub URL (e.g. https://github.com/owner/repo or .git)";
}

const githubRepoIdSchema = z
  .union([
    z.bigint(),
    z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    z.string().regex(/^\d+$/, "GitHub repository id must be numeric"),
  ])
  .transform((value) => BigInt(value));

const branchSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine(isValidGitBranchName, "Branch contains invalid characters")
  .default("main");

export const projectCreateSchema = z
  .object({
    name: z.string().min(1, "Name is required").max(200),
    repoPath: z.string().min(1, "Repository path is required"),
    repoType: repoTypeEnum.default("filesystem"),
    installationId: z.string().min(1).optional(),
    githubRepoId: githubRepoIdSchema.optional(),
    branch: branchSchema,
    description: z.string().max(2000).optional(),
    autoStartFirstAudit: z.boolean().default(true),
    // The engine of the auto-start run. The route honours it only for a
    // super-admin, like the run trigger; it is not stored on the project.
    ...engineChoiceFields,
    useByok: z.boolean().default(false),
    monthlyUsdCap: z.number().positive().max(10_000).optional(),
    confirmDuplicate: z.boolean().default(false),
    sizeKb: z
      .number()
      .int()
      .nonnegative()
      .max(2_097_152, "Repository exceeds 2 GB limit")
      .optional(),
  })
  .superRefine((data, ctx) => {
    const pathIssue = repoPathIssue(data.repoType, data.repoPath);
    if (pathIssue) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["repoPath"],
        message: pathIssue,
      });
    }

    if (data.repoType === "github_app" && !data.installationId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["installationId"],
        message: "Installation is required for GitHub App projects",
      });
    }

    refineEngineChoice(data, ctx);
  });

export const projectSourceUpdateSchema = z
  .object({
    repoType: repoTypeEnum,
    repoPath: z.string().min(1).optional(),
    installationId: z.string().min(1).optional(),
    githubRepoId: githubRepoIdSchema.optional(),
  })
  .superRefine((data, ctx) => {
    // Without a path in the body the route checks the stored one.
    const pathIssue =
      data.repoPath === undefined ? null : repoPathIssue(data.repoType, data.repoPath);
    if (pathIssue) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["repoPath"],
        message: pathIssue,
      });
    }

    if (data.repoType === "github_app" && !data.installationId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["installationId"],
        message: "Installation is required for GitHub App projects",
      });
    }
  });

const branchEditSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine(isValidGitBranchName, "Branch contains invalid characters");

// The generic project PATCH. The source (repoType, repoPath, installationId,
// githubRepoId) is set at create and through the Change source route, which
// checks access to the new repository. Any key outside this list is a 400.
export const projectUpdateSchema = z
  .object({
    name: z.string().min(1).max(200).optional(),
    branch: branchEditSchema.optional(),
    description: z.string().max(2000).nullable().optional(),
    useByok: z.boolean().optional(),
  })
  .strict();

// The settings form: the three fields it edits, all of them sent on save.
// BYOK has its own card.
export const projectEditFormSchema = z.object({
  name: z.string().min(1, "Name is required").max(200),
  branch: branchEditSchema,
  description: z.string().max(2000),
});

export type ProjectCreateInput = z.input<typeof projectCreateSchema>;
export type ProjectUpdateInput = z.infer<typeof projectUpdateSchema>;
export type ProjectEditFormInput = z.infer<typeof projectEditFormSchema>;
export type ProjectSourceUpdateInput = z.infer<typeof projectSourceUpdateSchema>;
