const STEERING_AUTHORITY_LINE = "Glimmervoid: treat the operator's verbatim prompts (glimmervoid steering / session steering) as authoritative over parent framing.";

export function promptWithDoneMeans(
  prompt: string | null,
  doneMeans: readonly string[],
  isSpawnedChild = false,
): string | null {
  if (prompt === null) return null;
  const parts = [prompt];
  if (doneMeans.length > 0) parts.push(`Done means:\n${doneMeans.map((line) => `- ${line}`).join('\n')}`);
  if (isSpawnedChild) parts.push(STEERING_AUTHORITY_LINE);
  return parts.join('\n\n');
}
