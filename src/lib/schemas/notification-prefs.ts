import { z } from "zod";

export const notificationPrefsPatchSchema = z
  .object({
    emailOnRunComplete: z.boolean().optional(),
    emailOnRunFailed: z.boolean().optional(),
    emailOnSourceDisconnected: z.boolean().optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, {
    message: "At least one notification preference is required",
  });

export type NotificationPrefsPatchInput = z.infer<
  typeof notificationPrefsPatchSchema
>;
