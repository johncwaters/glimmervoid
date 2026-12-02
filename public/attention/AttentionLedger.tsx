import { For, createEffect } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { Button } from '../ui/Button.tsx';
import { mountIsland } from '../ui/island.ts';
import { Pressable } from '../ui/Pressable.tsx';
import type { createSyncedSignal } from '../ui/store-signal.ts';

type SyncedSignal<Value> = ReturnType<typeof createSyncedSignal<Value>>;

export interface AttentionLedgerEntry {
  key: string;
  sessionId: string;
  seq: number;
  text: string;
}

export interface AttentionLedgerView {
  countText: string;
  isHidden: boolean;
  isOpen: boolean;
  entries: readonly AttentionLedgerEntry[];
}

interface AttentionLedgerProps {
  view: SyncedSignal<AttentionLedgerView>;
  onToggle: () => void;
  onOpen: (sessionId: string) => void;
}

function AttentionLedgerBody(props: AttentionLedgerProps & { ledger: HTMLDivElement }): JSX.Element {
  const view = () => props.view.read();
  createEffect(() => view().isHidden, (isHidden) => {
    props.ledger.hidden = isHidden;
  });
  return (
    <>
      <span class="attention-ledger-count">{view().countText}</span>
      <Button variant="quiet" size="small" label="Answers" class="attention-ledger-answers" ariaExpanded={view().isOpen ? 'true' : 'false'} onClick={() => props.onToggle()} />
      <ol class="attention-ledger-list" hidden={!view().isOpen}>
        <For each={view().entries} keyed={(entry) => entry.key}>
          {(entry) => (
            <li>
              <Pressable class="attention-ledger-item" text={entry().text} onClick={() => props.onOpen(entry().sessionId)} />
            </li>
          )}
        </For>
      </ol>
    </>
  );
}

export function mountAttentionLedger(props: AttentionLedgerProps): HTMLDivElement {
  const ledger = (<div class="attention-ledger" hidden />) as HTMLDivElement;
  mountIsland(ledger, () => <AttentionLedgerBody {...props} ledger={ledger} />, { lifecycleHost: document.documentElement });
  return ledger;
}
