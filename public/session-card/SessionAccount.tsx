import type { JSX } from '@solidjs/web';
import { SWITCH_ICON_PATH, createLineIcon } from '../svg-dom.ts';
import { Button } from '../ui/Button.tsx';
import { mountIsland } from '../ui/island.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';

interface SessionAccountProps {
  accountLabel: string | null;
  switchAccount: () => void;
}

export interface SessionAccountChip {
  show: (accountLabel: string | null) => void;
  unmount: () => void;
}

function SessionAccount(props: SessionAccountProps): JSX.Element {
  return (
    <>
      <span class="session-account" hidden={props.accountLabel === null}>{props.accountLabel ?? ''}</span>
      <Button
        variant="icon"
        size="small"
        label="Switch account"
        icon={createLineIcon(SWITCH_ICON_PATH)}
        action="switch-account"
        class="session-account-switch"
        hidden={props.accountLabel === null}
        ref={(element) => element.setAttribute('aria-haspopup', 'dialog')}
        onClick={() => props.switchAccount()}
      />
    </>
  );
}

export function mountSessionAccount(host: HTMLElement, switchAccount: () => void): SessionAccountChip {
  const accountLabel = createSyncedSignal<string | null>(null);
  const unmount = mountIsland(host, () => (
    <SessionAccount accountLabel={accountLabel.read()} switchAccount={switchAccount} />
  ), { lifecycleHost: document.body });
  return { show: (nextLabel) => { accountLabel.update(nextLabel); }, unmount };
}
