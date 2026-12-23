import { z } from "zod";

// Shape of the `## Coverage` section mandated by `AUDIT_OUTPUT_FORMAT`
// (src/lib/audit/prompt-sanitizer.ts) and parsed by `parseCoverageSection`
// (src/lib/audit/parser.ts) into `AuditResult.coverageJson`. Persist-only: no UI
// reads it yet.
export interface Coverage {
  sections: {
    title: string;
    status: "covered_findings" | "covered_clean" | "not_covered";
    findingRefs?: string[]; // ["C-01","M-03"] at covered_findings
    reason?: string; // at not_covered
  }[];
}

export const coverageSchema: z.ZodType<Coverage> = z.object({
  sections: z.array(
    z.object({
      title: z.string(),
      status: z.enum(["covered_findings", "covered_clean", "not_covered"]),
      findingRefs: z.array(z.string()).optional(),
      reason: z.string().optional(),
    })
  ),
});
