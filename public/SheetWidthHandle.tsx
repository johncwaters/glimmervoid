import { createRoot, flush } from 'solid-js';
import { insert } from '@solidjs/web';
import type { JSX } from '@solidjs/web';

interface SheetWidthHandleProps {
  label: string;
  handleRef: (element: HTMLDivElement) => void;
}

function SheetWidthHandle(props: SheetWidthHandleProps): JSX.Element {
  return (
    <div
      ref={(element) => {
        element.setAttribute('role', 'separator');
        element.setAttribute('aria-orientation', 'vertical');
        element.setAttribute('aria-label', props.label);
        props.handleRef(element);
      }}
      class="sheet-width-handle"
      tabindex={0}
    />
  );
}

export function createSheetWidthHandle(label: string): HTMLElement {
  let handle!: HTMLDivElement;
  const fragment = document.createDocumentFragment();
  let disposeRoot: (() => void) | undefined;
  createRoot((dispose) => {
    disposeRoot = dispose;
    insert(fragment, () => <SheetWidthHandle label={label} handleRef={(element) => { handle = element; }} />);
  });
  flush();
  disposeRoot?.();
  return handle;
}
