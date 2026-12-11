import { For, Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import secretRevokeAction from '../state/actions/secret-revoke.ts';
import { Button } from '../ui/Button.tsx';
import { EmptyState } from '../ui/EmptyState.tsx';
import { Tag } from '../ui/Tag.tsx';
import type { SecretEntry } from './vault-secrets-core.ts';

export function SecretAccessRows(props: { entry: SecretEntry }): JSX.Element {
  return (
    <Show when={props.entry.access.length > 0} fallback={<EmptyState variant="boxed" text="No project may read it yet. The first agent that asks shows a card on its session." />}>
      <div class="vault-access">
        <For each={props.entry.access} keyed={(access) => access.project}>
          {(access) => (
            <div class="vault-access-row">
              <span class="vault-access-path">{access().project}</span>
              <span class="vault-access-state"><Tag text={access().isAllowed ? 'Allowed' : 'Denied'} tone={access().isAllowed ? 'muted' : 'failed'} /></span>
              <Button variant="quiet" size="small" label="Revoke" action="secret-revoke" onClick={() => { void secretRevokeAction({ project: access().project, name: props.entry.name }); }} />
            </div>
          )}
        </For>
      </div>
    </Show>
  );
}
