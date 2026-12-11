import { Show, createMemo } from 'solid-js';
import type { JSX } from '@solidjs/web';
import ageFileRemoveAction from '../state/actions/age-file-remove.ts';
import { openConfirmDialog } from '../session-card/modal.ts';
import { Button } from '../ui/Button.tsx';
import { SectionHeading } from '../ui/SectionHeading.tsx';
import { KeyGlyph } from './KeyGlyph.tsx';
import { SecretAccessRows } from './SecretAccessRows.tsx';
import { removeConfirmMessageOf, valueFieldOf } from './vault-secrets-core.ts';
import type { SecretEntry, VaultSource } from './vault-secrets-core.ts';

export function SecretDetail(props: { entry: SecretEntry; source: VaultSource; onUpdate: (name: string) => void }): JSX.Element {
  const valueField = createMemo(() => valueFieldOf(props.entry, props.source));
  const confirmRemove = (): void => {
    const name = props.entry.name;
    openConfirmDialog({ title: `Remove ${name}`, message: removeConfirmMessageOf(name), confirmLabel: 'Remove', danger: true, onConfirm: () => { void ageFileRemoveAction({ name }); } });
  };
  return (
    <section class="vault-detail" aria-label={props.entry.name}>
      <div class="vault-detail-head">
        <KeyGlyph size={18} />
        <h2 class="vault-detail-title">{props.entry.name}</h2>
      </div>
      <div class="vault-field">
        <span class="ui-label vault-field-label">Value</span>
        <div class="vault-value-row" data-state={valueField().canUpdate ? 'stored' : 'elsewhere'}>
          <span class="vault-value-text">{valueField().text}</span>
          <Show when={valueField().canUpdate}>
            <Button variant="secondary" size="small" label="Update" action="age-file-update-open" onClick={() => props.onUpdate(props.entry.name)} />
          </Show>
        </div>
        <span class="vault-meta">{valueField().caption}</span>
      </div>
      <div class="vault-field">
        <SectionHeading title="Projects" level={3} count={props.entry.access.length} />
        <SecretAccessRows entry={props.entry} />
      </div>
      <Show when={props.entry.isStored}>
        <div class="vault-detail-foot">
          <Button variant="danger" size="small" label="Remove" action="age-file-remove" onClick={confirmRemove} />
        </div>
      </Show>
    </section>
  );
}
