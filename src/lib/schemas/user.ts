import { z } from "zod";

// A saved credential goes into an HTTP header on every call to GitHub or
// Anthropic. Real tokens and keys are printable ASCII. Any other character (an
// accent, a control byte, a tab, a zero-width space from a copy-paste) is a
// typo at best and breaks the header at worst, so it is refused at save time.
const PRINTABLE_ASCII = /^[\x20-\x7E]+$/;

export const githubTokenSchema = z.object({
  token: z
    .string()
    .trim()
    .min(40, "GitHub token looks too short")
    .max(255, "GitHub token is too long")
    .refine(
      (v) => v.startsWith("ghp_") || v.startsWith("github_pat_"),
      "Token must start with 'ghp_' or 'github_pat_'"
    )
    .regex(PRINTABLE_ASCII, "GitHub token can only contain printable ASCII characters"),
});

export type GithubTokenInput = z.infer<typeof githubTokenSchema>;

export const anthropicApiKeySchema = z.object({
  apiKey: z
    .string()
    .trim()
    .min(30, "Anthropic API key looks too short")
    .max(500, "Anthropic API key is too long")
    .refine((v) => v.startsWith("sk-ant-"), "Key must start with 'sk-ant-'")
    .regex(PRINTABLE_ASCII, "Anthropic API key can only contain printable ASCII characters"),
});

export type AnthropicApiKeyInput = z.infer<typeof anthropicApiKeySchema>;

