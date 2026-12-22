import { Show } from 'solid-js';
import type { Accessor } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { mountIsland } from '../ui/island.ts';
import { Message } from '../ui/Message.tsx';

export interface PackPanelFrame {
  frame: HTMLIFrameElement;
  silentNoticeText: string | null;
}

function PackPanel(props: { panelFrame: Accessor<PackPanelFrame> }): JSX.Element {
  return (
    <>
      {props.panelFrame().frame}
      <Show when={props.panelFrame().silentNoticeText}>
        {(noticeText) => <div class="pack-panel-notice"><Message tone="warning" text={noticeText()} /></div>}
      </Show>
    </>
  );
}

export function mountPackPanel(host: HTMLElement, panelFrame: Accessor<PackPanelFrame>): void {
  mountIsland(host, () => <PackPanel panelFrame={panelFrame} />);
}
