import { Show } from 'solid-js';
import { mountIsland } from '../ui/island.ts';
import type { PenMarkView } from './pen-mark-core.ts';

const PILCROW = String.fromCharCode(0xb6);

export function penMarkHostOf(view: PenMarkView): HTMLElement {
  const host = <span class="wb-doc-mark" /> as HTMLElement;
  mountIsland(host, () => (
    <>
      <Show when={view.isPilcrow}><span class="wb-doc-mark-pilcrow">{PILCROW}</span></Show>
      <Show when={view.struckText}><del class="wb-doc-mark-deletion">{view.struckText}</del></Show>
      <Show when={view.addedText}><ins class="wb-doc-mark-insertion">{view.addedText}</ins></Show>
      <Show when={view.highlightedText}><span class="wb-doc-mark-highlight">{view.highlightedText}</span></Show>
      <Show when={view.noteCode || view.noteBody}>
        <span class="wb-doc-mark-note">
          <Show when={view.noteCode}><span class="wb-doc-mark-code">{view.noteCode}</span></Show>
          {view.noteBody}
        </span>
      </Show>
    </>
  ));
  return host;
}
