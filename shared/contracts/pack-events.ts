import { z } from 'zod';

export const EVENTS_PER_SESSION_MAX = 20;
export const SEEN_EVENT_IDS_MAX = 500;

const clippedText = (maxChars: number) => z.string().transform((text) => text.slice(0, maxChars));

export const LauncherEvent = z.object({
  id: z.string().min(1).max(200),
  title: clippedText(300),
  url: z.string().max(2048).optional().catch(undefined),
  text: clippedText(4000).optional(),
});
export type LauncherEvent = z.infer<typeof LauncherEvent>;

export const LauncherEvents = z.object({ events: z.array(z.unknown()).max(200) });
