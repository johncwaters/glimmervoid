import { Show, createEffect, createMemo } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { createActionStatus } from '../action-status.ts';
import { openEditor } from '../hooks-panel.ts';
import { DUPLICATE_LABEL, PREVIEW_HINT, PREVIEW_LABEL, deleteConfirmText, duplicateDraft, hookMetaLine, missingProjectsLine, settingsEntryPreview, targetLine, toggledHook } from '../hooks-view-core.ts';
import type { HookProject, HookRecord } from '../hooks-view-core.ts';
import { openConfirmDialog } from '../session-card/modal.ts';
import { isOptimisticHookId } from '../state/hooks-core.ts';
import { Button } from '../ui/Button.tsx';
import { Checkbox } from '../ui/Checkbox.tsx';
import { Disclosure } from '../ui/Disclosure.tsx';
import { deleteHookRecord, isPreviewOpen, notePreviewToggled, rowRequestOf, runRowRequest, saveHookRecord, settleToggle } from './hooks-list-state.ts';

export function HookRow(props: { hook: HookRecord; projects: HookProject[] }): JSX.Element {
  let row: HTMLElement | undefined;
  const status = createActionStatus('hooks-row-status');
  const request = createMemo(() => rowRequestOf(props.hook.id));
  const isBusy = createMemo(() => request()?.tone === 'busy' || isOptimisticHookId(props.hook.id));
  createEffect(request, (shown) => {
    if (!shown) { status.clear(); return; }
    status.show(shown.tone, shown.text);
  });
  const toggle = (isOn: boolean): void => {
    const { id } = props.hook;
    const nextHook = toggledHook(props.hook);
    void runRowRequest(id, () => saveHookRecord(nextHook), isOn ? 'Turning the hook on.' : 'Turning the hook off.').then(() => settleToggle(row, props.hook.enabled !== false));
  };
  const remove = (): void => {
    const hook = props.hook;
    openConfirmDialog({ title: 'Delete hook', message: deleteConfirmText(hook), confirmLabel: 'Delete', danger: true, onConfirm: () => { void runRowRequest(hook.id, () => deleteHookRecord(hook), 'Deleting the hook.'); } });
  };
  return (
    <article ref={(element) => { row = element; }} class="hooks-row" aria-label={props.hook.name} data-state={props.hook.enabled === false ? 'off' : undefined}>
      <div class="hooks-row-main">
        <div class="hooks-row-head">
          <span class="hooks-row-name">{props.hook.name}</span>
          <Show when={props.hook.matcher}><span class="hooks-row-event">{props.hook.matcher}</span></Show>
        </div>
        <code class="hooks-row-target">{targetLine(props.hook)}</code>
        <p class="hooks-row-meta">{hookMetaLine(props.hook, props.projects)}</p>
        <Show when={missingProjectsLine(props.hook, props.projects)}>
          {(line) => <p class="hooks-row-meta" data-tone="warn">{line()}</p>}
        </Show>
        <Disclosure class="hooks-preview" summaryClass="hooks-preview-summary" summary={PREVIEW_LABEL} open={isPreviewOpen(props.hook.id)} onToggle={(isOpen) => notePreviewToggled(props.hook.id, isOpen)}>
          <p class="hooks-field-hint">{PREVIEW_HINT}</p>
          <pre class="hooks-preview-code">{settingsEntryPreview(props.hook)}</pre>
        </Disclosure>
        {status.element}
      </div>
      <div class="hooks-row-actions">
        <Checkbox label="On" checked={props.hook.enabled !== false} disabled={isBusy()} accessibleName={`${props.hook.name} enabled`} onChange={toggle} />
        <Button variant="secondary" size="small" label="Edit" action="edit-hook" ariaLabel={`Edit ${props.hook.name}`} disabled={isBusy()} onClick={() => openEditor(props.hook)} />
        <Button variant="secondary" size="small" label={DUPLICATE_LABEL} action="duplicate-hook" ariaLabel={`Duplicate ${props.hook.name}`} disabled={isBusy()} onClick={() => openEditor(null, duplicateDraft(props.hook))} />
        <Button variant="danger" size="small" label="Delete" action="delete-hook" ariaLabel={`Delete ${props.hook.name}`} disabled={isBusy()} onClick={remove} />
      </div>
    </article>
  );
}
