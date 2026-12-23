import { z } from "zod";

/** The longest audit prompt a person can save, as a project prompt or as a seed. */
export const PROMPT_CONTENT_MAX_CHARS = 20_000;

export const promptConfigUpdateSchema = z.object({
  userContent: z.string().max(PROMPT_CONTENT_MAX_CHARS).nullable(),
});

export type PromptConfigUpdateInput = z.infer<typeof promptConfigUpdateSchema>;
