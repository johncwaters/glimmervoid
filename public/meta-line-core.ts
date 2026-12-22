const MIDDLE_DOT = String.fromCharCode(183);

export function metaLineOf(parts: readonly (string | null | undefined)[]): string {
  return parts.filter(Boolean).join(` ${MIDDLE_DOT} `);
}
