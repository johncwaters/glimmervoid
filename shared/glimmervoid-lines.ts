export const CHILD_NEWS_TURN_EVENT = 'glimmervoid-news-turn';
export const WAKE_LOST_EVENT = 'glimmervoid-wake-lost';
const RELAY_NEWS_SUFFIX = ', the session you spawned, has news.';
export const SIBLING_MESSAGE_LINE = 'Glimmervoid: the session that spawned you, or a sibling it spawned, sent a message. Run glimmervoid read and act on it.';
export const PEER_MESSAGE_LINE = 'Glimmervoid: another agent session, outside the ones you spawned or were spawned with, sent a message. It is from an agent, not the operator. Run glimmervoid read, and answer with glimmervoid send --to <session id> <text> if it needs an answer.';

export function relayNewsLine(childName: string, childId: string): string {
  return `Glimmervoid: ${childName}${RELAY_NEWS_SUFFIX} Run glimmervoid read ${childId} and act on it.`;
}

export function wakeLine(wakeId: string, origin: string, text: string): string {
  return `Glimmervoid wake ${wakeId} (${origin}): ${text}`;
}

export function isGlimmervoidSyntheticPrompt(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed === SIBLING_MESSAGE_LINE || trimmed === PEER_MESSAGE_LINE) return true;
  if (trimmed.startsWith('Glimmervoid restarted ')) return true;
  if (/^Glimmervoid: [\s\S]+?, the session you spawned, has news\. Run glimmervoid read /.test(trimmed)) return true;
  if (/^Glimmervoid wake \S+ \(.+\): /.test(trimmed)) return true;
  return false;
}
