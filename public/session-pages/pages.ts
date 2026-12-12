import { changesPage } from '../review/review-reader.ts';
import { registerSessionPage } from '../page-registry.ts';

export function registerSessionPages() {
  registerSessionPage(changesPage);
}
