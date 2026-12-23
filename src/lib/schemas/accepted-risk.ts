import { z } from "zod";

export const acceptedRiskCreateSchema = z.object({
  title: z.string().min(1).max(200),
  description: z.string().max(2000).optional(),
  domains: z.array(z.string()).min(1),
  expiresAt: z.string().datetime().optional(),
});

export const acceptedRiskUpdateSchema = z.object({
  title: z.string().min(1).max(200).optional(),
  description: z.string().max(2000).nullable().optional(),
  domains: z.array(z.string()).min(1).optional(),
  expiresAt: z.string().datetime().nullable().optional(),
});

export type AcceptedRiskCreateInput = z.infer<typeof acceptedRiskCreateSchema>;
export type AcceptedRiskUpdateInput = z.infer<typeof acceptedRiskUpdateSchema>;
