import { clock } from './clock.ts';

export function nextSuggestedName(baseName: string, names: readonly string[]) {
  const taken = new Set(names);
  if (!taken.has(baseName)) return baseName;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${baseName} (${i})`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${baseName} (${clock.nowMs()})`;
}

export function sanitizeSessionName(value: unknown): string | null {
  const name = String(value ?? '')
    .replace(/[^a-zA-Z0-9_\-. ()]+/g, '-')
    .replace(/-{2,}/g, '-')
    .trim()
    .replace(/^[-.\s]+|[-.\s]+$/g, '')
    .slice(0, 64)
    .trim();
  if (!name) return null;
  return name;
}
