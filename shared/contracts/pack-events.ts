import { z } from 'zod';

export const EVENTS_PER_SESSION_MAX = 20;
export const SEEN_EVENT_IDS_MAX = 500;

const UNSAFE_EVENT_CHARS = /(?:[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029]|\p{Cf}|\p{Default_Ignorable_Code_Point})/gu;
const UNSAFE_URL_CHARS = /(?:[\u0000-\u001f\u007f-\u009f\u2028\u2029]|\p{Cf}|\p{Default_Ignorable_Code_Point})/u;

function cleanAndClip(text: string, maxChars: number): string {
  return text.replace(UNSAFE_EVENT_CHARS, '').slice(0, maxChars);
}

const clippedText = (maxChars: number) => z.string().transform((text) => cleanAndClip(text, maxChars));

function parseCleanHttpUrl(url: string): string | undefined {
  if (UNSAFE_URL_CHARS.test(url)) return undefined;
  const parsed = URL.parse(url);
  if (parsed === null || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) return undefined;
  return UNSAFE_URL_CHARS.test(parsed.href) ? undefined : parsed.href;
}

export const LauncherEvent = z.object({
  id: z.string().min(1).max(200).transform((text) => cleanAndClip(text, 200)).refine((text) => text.trim().length > 0),
  title: clippedText(300),
  url: z.string().max(2048).transform(parseCleanHttpUrl).optional().catch(undefined),
  text: clippedText(4000).optional(),
});
export type LauncherEvent = z.infer<typeof LauncherEvent>;

export const LauncherEvents = z.object({ events: z.array(z.unknown()).max(200) });
