import type { JSX } from '@solidjs/web';
import { mountIsland } from '../ui/island.ts';

interface ViewPanelProps {
  id: string;
  panelClass: string;
  hasPanelChrome: boolean;
  label: string;
  panelRef: (panel: HTMLElement) => void;
}

function ViewPanel(props: ViewPanelProps): JSX.Element {
  return (
    <section
      id={props.id}
      class={[props.panelClass, { 'view-panel': props.hasPanelChrome }]}
      aria-label={props.label}
      hidden
      ref={(element) => props.panelRef(element)}
    />
  );
}

export function mountViewPanel(
  main: HTMLElement,
  options: Omit<ViewPanelProps, 'panelRef'>,
): HTMLElement {
  let panel!: HTMLElement;
  mountIsland(
    main,
    () => <ViewPanel {...options} panelRef={(element) => { panel = element; }} />,
    { lifecycleHost: document.documentElement },
  );
  return panel;
}
