import { HOME_SERVER } from '../server-url.ts';
import { repositoryCloneJobs, watchRepositoryClones } from '../state/collections/repository-clones.ts';
import type { SessionUi } from './card-registry.ts';
import { sessionUIs } from './card-registry.ts';
import { cloneOverlayTextFor } from './clone-progress-core.ts';

export function paintCloneOverlay(ui: SessionUi, ensureOverlay: (termWrap: HTMLElement) => void): void {
  const statusText = ui.server === HOME_SERVER ? cloneOverlayTextFor(ui.currentState, ui.path, repositoryCloneJobs()) : null;
  if (statusText === null) {
    if (!ui.card.dataset.setupStatus) return;
    delete ui.card.dataset.setupStatus;
    const label = ui.termWrap.querySelector(':scope > .terminal-connecting .terminal-connecting-label');
    if (label) label.textContent = 'Connecting';
    return;
  }
  ensureOverlay(ui.termWrap);
  ui.card.dataset.setupStatus = 'cloning';
  const label = ui.termWrap.querySelector(':scope > .terminal-connecting .terminal-connecting-label');
  if (label) label.textContent = statusText;
}

export function watchCloneOverlays(ensureOverlay: (termWrap: HTMLElement) => void): void {
  watchRepositoryClones(() => {
    for (const ui of sessionUIs.values()) paintCloneOverlay(ui, ensureOverlay);
  });
}
