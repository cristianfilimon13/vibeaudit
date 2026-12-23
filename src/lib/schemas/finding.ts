import { z } from "zod";

export const findingUpdateSchema = z
  .object({
    status: z.enum(["OPEN", "FALSE_POSITIVE", "ACCEPTED_RISK", "RESOLVED"]),
    acceptedRiskId: z.string().optional(),
  })
  .refine(
    (data) =>
      data.status !== "ACCEPTED_RISK" || Boolean(data.acceptedRiskId),
    {
      message: "acceptedRiskId is required when status is ACCEPTED_RISK",
      path: ["acceptedRiskId"],
    }
  );

export type FindingUpdateInput = z.infer<typeof findingUpdateSchema>;

export const rescanRequestSchema = z.object({
  findingIds: z.array(z.string().min(1)).min(1).max(100).optional(),
});

export type RescanRequestInput = z.infer<typeof rescanRequestSchema>;
