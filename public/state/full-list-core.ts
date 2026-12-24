import type { MessageOrigin } from './define-collection.ts';

export function rowsAfterFullList<Row>(previousById: Record<string, Row>, listedById: Record<string, Row>, origin: MessageOrigin): Record<string, Row> {
  const keptRows = Object.entries(previousById).filter(([sessionId]) => origin.isHeldByAnother(sessionId));
  return { ...listedById, ...Object.fromEntries(keptRows) };
}
