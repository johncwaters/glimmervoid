const RETRYABLE_REFUSAL_CODES = new Set([408, 425, 429]);

export function isFinalHttpRefusal(statusCode: number): boolean {
  return statusCode >= 400 && statusCode < 500 && !RETRYABLE_REFUSAL_CODES.has(statusCode);
}
