import { For, Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { ActionStatusLine } from '../ui/ActionStatusLine.tsx';
import { Button } from '../ui/Button.tsx';
import type { CatalogActionHandlers, CatalogButton } from './packs-catalog-core.ts';

interface CatalogActionsProps {
  buttons: readonly CatalogButton[];
  statusKey: string | null;
  handlers: CatalogActionHandlers;
}

export function CatalogActions(props: CatalogActionsProps): JSX.Element {
  return (
    <>
      <For each={props.buttons} keyed={(catalogButton) => catalogButton.id}>
        {(catalogButton) => (
          <Button
            variant={catalogButton().variant}
            size="small"
            label={catalogButton().label}
            action={catalogButton().action}
            disabled={props.handlers.isBusy(catalogButton().statusKey)}
            onClick={() => props.handlers.runRequest(catalogButton().statusKey, catalogButton().request)}
          />
        )}
      </For>
      <Show when={props.statusKey}>
        {(statusKey) => (
          <ActionStatusLine
            class="settings-view-pack-status"
            tone={props.handlers.statusLineOf(statusKey()).tone}
            text={props.handlers.statusLineOf(statusKey()).text}
          />
        )}
      </Show>
    </>
  );
}
