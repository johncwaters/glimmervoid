const STEERING_AUTHORITY_LINE = 'Glimmervoid: the root operator prompts (glimmervoid steering / session steering) give the overall goal; the parent note sets your assigned slice; if they conflict, ask the parent before widening scope.';

export function promptWithDoneMeans(
  prompt: string | null,
  doneMeans: readonly string[],
  isSpawnedChild = false,
  promptSuffix: string | null = null,
): string | null {
  if (prompt === null) return null;
  const parts = [prompt];
  if (doneMeans.length > 0) parts.push(`Done means:\n${doneMeans.map((line) => `- ${line}`).join('\n')}`);
  if (isSpawnedChild) parts.push(STEERING_AUTHORITY_LINE);
  if (promptSuffix) parts.push(promptSuffix);
  return parts.join('\n\n');
}
