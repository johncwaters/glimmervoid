import { sessionCardsOf } from './card-registry.ts';
import { nextSuggestedName } from '#shared/session-naming.ts';
import { HOME_SERVER } from '../server-url.ts';
import type { ServerKey } from '../server-url.ts';

function currentSessionNames(server: ServerKey) {
  const names: string[] = [];
  for (const [, ui] of sessionCardsOf(server)) names.push(ui.card.dataset.session ?? '');
  return names;
}

export function suggestSessionName(baseName: string | null | undefined, server: ServerKey = HOME_SERVER) {
  return nextSuggestedName(baseName ?? '', currentSessionNames(server));
}
