import { z } from 'zod';

export const PhoneAlert = z.object({
  sessionId: z.string(),
  category: z.string(),
  message: z.string(),
  raisedAtMs: z.number(),
  hasReachedPhone: z.boolean(),
  sends: z.array(z.object({ targetId: z.string(), isRefused: z.boolean() })).nullable(),
});
export type PhoneAlert = z.infer<typeof PhoneAlert>;

export const PhoneAlertsFile = z.object({ version: z.literal(1), alerts: z.array(PhoneAlert) });
