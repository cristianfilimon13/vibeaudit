import { z } from "zod";

export const repoDetectSchema = z.object({
  source: z.enum(["github", "url"]),
  target: z.string().trim().min(1),
  branch: z.string().trim().min(1).max(200).optional(),
});

export type RepoDetectInput = z.infer<typeof repoDetectSchema>;
