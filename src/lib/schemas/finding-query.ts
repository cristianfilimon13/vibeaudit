import { z } from "zod";

export const findingQuerySchema = z.object({
  includeHidden: z
    .enum(["0", "1", "true", "false"])
    .optional()
    .transform((value) => value === "1" || value === "true"),
});

export type FindingQueryInput = z.infer<typeof findingQuerySchema>;
