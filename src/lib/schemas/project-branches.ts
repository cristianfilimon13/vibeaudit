import { z } from "zod";

/** The part of the GET /api/projects/[id]/branches answer that the branch picker reads. */
export const projectBranchesResponseSchema = z.object({
  branches: z.array(z.string()),
  currentBranch: z.string().nullable(),
});
