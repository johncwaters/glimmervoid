import { Show, flush } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { markAsNotCredential } from '../dom-helpers.ts';
import { PressableSpan } from '../ui/PressableSpan.tsx';
import { mountIsland } from '../ui/island.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { nameEditOutcome } from './card-titles-core.ts';
import type { NameEdit } from './card-titles-core.ts';

interface SessionNameOptions {
  className: string;
  onSelect?: () => void;
  beginEdit: () => NameEdit | null;
}

interface SessionNameProps extends SessionNameOptions {
  name: string;
  edit: NameEdit | null;
  editName: () => void;
  submit: () => void;
  commit: () => void;
  cancel: () => void;
  inputRef: (element: HTMLInputElement) => void;
}

export interface SessionNameField {
  show: (name: string) => void;
  commit: () => void;
  close: () => void;
}

const NAME_MAX_LENGTH = 64;

function SessionName(props: SessionNameProps): JSX.Element {
  const onEditorKey = (event: KeyboardEvent): void => {
    event.stopPropagation();
    const run = { Enter: props.submit, Escape: props.cancel }[event.key];
    if (!run) return;
    event.preventDefault();
    run();
  };
  const onNameKey = (event: KeyboardEvent): void => {
    if (event.key !== 'F2' && event.key !== 'Enter') return;
    event.preventDefault();
    props.editName();
  };
  return (
    <Show
      when={props.edit}
      fallback={
        <PressableSpan
          class={props.className}
          onClick={() => props.name ? props.onSelect?.() : props.editName()}
          onDblClick={(event) => {
            event.preventDefault();
            props.editName();
          }}
          onKeyDown={onNameKey}
        >
          {props.name || 'Set starting name'}
        </PressableSpan>
      }
    >
      {(edit) => (
        <span class={props.className}>
          <input ref={(input) => props.inputRef(markAsNotCredential(input))} type="text" class="session-rename-input" aria-label="Session name" placeholder="Starting name" value={edit().nameBefore} maxlength={NAME_MAX_LENGTH} onBlur={() => props.commit()} onKeyDown={onEditorKey} />
        </span>
      )}
    </Show>
  );
}

export function mountSessionName(host: HTMLElement, initialName: string, options: SessionNameOptions): SessionNameField {
  const name = createSyncedSignal(initialName);
  const edit = createSyncedSignal<NameEdit | null>(null);
  let input: HTMLInputElement | undefined;
  const finish = (shownName: string): void => {
    edit.update(null);
    name.update(shownName);
  };
  const editName = (): void => {
    if (edit.peek()) return;
    edit.update(options.beginEdit());
    flush();
    input?.focus();
    input?.select();
  };
  const settle = (keepsEditingOnRefusal: boolean): void => {
    const openEdit = edit.peek();
    if (!openEdit) return;
    const outcome = nameEditOutcome(input?.value ?? '', openEdit, keepsEditingOnRefusal);
    if (outcome.kind === 'keep-editing') {
      openEdit.showRefusal(outcome.refusal);
      input?.select();
      return;
    }
    finish(outcome.shownName);
    if (outcome.kind === 'rename') openEdit.rename(outcome.shownName);
    if (outcome.kind === 'refuse') openEdit.showRefusal(outcome.refusal);
    openEdit.onFinished(outcome.shownName);
  };
  const cancel = (): void => {
    const openEdit = edit.peek();
    if (!openEdit) return;
    const shownName = openEdit.currentName();
    finish(shownName);
    openEdit.onFinished(shownName);
  };
  const close = mountIsland(host, () => (
    <SessionName {...options} name={name.read()} edit={edit.read()} editName={editName} submit={() => settle(true)} commit={() => settle(false)} cancel={cancel} inputRef={(renderedInput) => { input = renderedInput; }} />
  ), { lifecycleHost: document.body });
  return { show: (nextName) => { name.update(nextName); }, commit: () => settle(false), close };
}
