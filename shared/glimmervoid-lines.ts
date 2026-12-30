export const CHILD_NEWS_TURN_EVENT = 'glimmervoid-news-turn';
export const WAKE_LOST_EVENT = 'glimmervoid-wake-lost';
const RELAY_NEWS_SUFFIX = ', the session you spawned, has news.';
export const SIBLING_MESSAGE_LINE = 'Glimmervoid: the session that spawned you, or a sibling it spawned, sent a message. Run glimmervoid read and act on it.';

export function relayNewsLine(childName: string, childId: string): string {
  return `Glimmervoid: ${childName}${RELAY_NEWS_SUFFIX} Run glimmervoid read ${childId} and act on it.`;
}

export function wakeLine(wakeId: string, origin: string, text: string): string {
  return `Glimmervoid wake ${wakeId} (${origin}): ${text}`;
}

export function isGlimmervoidSyntheticPrompt(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed === SIBLING_MESSAGE_LINE) return true;
  if (trimmed.startsWith('Glimmervoid restarted ')) return true;
  if (/^Glimmervoid: [\s\S]+?, the session you spawned, has news\. Run glimmervoid read /.test(trimmed)) return true;
  if (/^Glimmervoid wake \S+ \(.+\): /.test(trimmed)) return true;
  return false;
}
