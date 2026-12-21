import { changesPage } from '../review/ReviewReader.tsx';
import { registerSessionPage } from '../page-registry.ts';

export function registerSessionPages() {
  registerSessionPage(changesPage);
}
