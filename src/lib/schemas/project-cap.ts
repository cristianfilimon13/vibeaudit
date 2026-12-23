import { z } from "zod";

export const projectCapUpdateSchema = z.object({
  monthlyUsdCap: z.number().min(0).max(100_000).nullable(),
  capAlertThreshold: z.number().int().min(0).max(100),
});

export const superAdminOverrideSchema = z.object({
  extraUsd: z.number().min(0.01).max(1_000),
});

export type ProjectCapUpdateInput = z.infer<typeof projectCapUpdateSchema>;
export type SuperAdminOverrideInput = z.infer<typeof superAdminOverrideSchema>;
