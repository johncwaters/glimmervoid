type PtySpawnFailureCode = "PTY_FILE_NOT_FOUND" | "PTY_CONPTY_FAILED" | "PTY_SPAWN_FAILED";

function errorCodeOf(error: unknown): string {
  if (!error || typeof error !== "object" || !("code" in error)) return "";
  return String(error.code || "");
}

function isBenignPtySocketError(error: unknown): boolean {
  const code = errorCodeOf(error);
  if (code.includes("EAGAIN")) return true;
  return code.includes("EIO") || code.includes("errno 5");
}

function ptySpawnFailureCodeOf(message: string): PtySpawnFailureCode {
  if (message.startsWith("File not found:")) return "PTY_FILE_NOT_FOUND";
  if (/conpty/i.test(message)) return "PTY_CONPTY_FAILED";
  return "PTY_SPAWN_FAILED";
}

function withPtySpawnFailureCode(error: unknown): unknown {
  if (!(error instanceof Error) || errorCodeOf(error) !== "") return error;
  return Object.assign(error, { code: ptySpawnFailureCodeOf(error.message) });
}

export { isBenignPtySocketError, withPtySpawnFailureCode };
