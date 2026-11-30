import { Show, flush } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { markAsNotCredential } from '../dom-helpers.ts';
import { PressableSpan } from '../ui/PressableSpan.tsx';
import { mountIsland } from '../ui/island.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { isTitleChanged, titleCutToFit, titleToSave } from './card-titles-core.ts';
import type { TitleEdit } from './card-titles-core.ts';

interface TaskTitleOptions {
  className: string;
  beginEdit: () => TitleEdit | null;
}

interface TaskTitleProps {
  className: string;
  title: string;
  nameShownWhenEmpty?: string;
  edit: TitleEdit | null;
  editTitle: () => void;
  save: () => void;
  saveAndKeepPlace: () => void;
  cancel: () => void;
  ref: (element: HTMLSpanElement) => void;
  inputRef: (element: HTMLInputElement) => void;
}

export interface TaskTitleField {
  show: (title: string | null, nameShownWhenEmpty?: string) => void;
  save: () => void;
  close: () => void;
}

function cutTyped(event: InputEvent & { currentTarget: HTMLInputElement }): void {
  const cutTitle = titleCutToFit(event.currentTarget.value);
  if (event.isComposing || cutTitle === event.currentTarget.value) return;
  event.currentTarget.value = cutTitle;
}

function TaskTitle(props: TaskTitleProps): JSX.Element {
  const onEditorKey = (event: KeyboardEvent): void => {
    event.stopPropagation();
    const run = { Enter: props.saveAndKeepPlace, Escape: props.cancel }[event.key];
    if (!run) return;
    event.preventDefault();
    run();
  };
  return (
    <Show
      when={props.edit}
      fallback={
        <PressableSpan
          ref={(element) => props.ref(element)}
          class={props.className}
          aria-label={props.title === '' ? 'Describe the task' : undefined}
          data-session-name={props.nameShownWhenEmpty}
          onClick={() => props.editTitle()}
        >
          {props.title}
        </PressableSpan>
      }
    >
      {(edit) => (
        <span class={props.className}>
          <input ref={(input) => props.inputRef(markAsNotCredential(input))} type="text" class="session-title-input" aria-label="Task" value={edit().title} placeholder={edit().placeholder} onBlur={() => props.save()} onInput={cutTyped} onKeyDown={onEditorKey} />
        </span>
      )}
    </Show>
  );
}

export function mountTaskTitle(host: HTMLElement, initialTitle: string | null, options: TaskTitleOptions): TaskTitleField {
  const title = createSyncedSignal(initialTitle ?? '');
  const nameShownWhenEmpty = createSyncedSignal<string | undefined>(undefined);
  const edit = createSyncedSignal<TitleEdit | null>(null);
  let element: HTMLElement = host;
  let input: HTMLInputElement | undefined;
  const editTitle = (): void => {
    if (edit.peek()) return;
    edit.update(options.beginEdit());
    flush();
    input?.focus();
    input?.select();
  };
  const save = (): void => {
    const openEdit = edit.peek();
    if (!openEdit) return;
    const typedText = input?.value ?? '';
    edit.update(null);
    if (isTitleChanged(typedText, openEdit)) openEdit.save(titleToSave(typedText));
  };
  const keepPlace = (): void => {
    flush();
    element.focus();
  };
  const saveAndKeepPlace = (): void => {
    save();
    keepPlace();
  };
  const cancel = (): void => {
    edit.update(null);
    keepPlace();
  };
  const close = mountIsland(host, () => (
    <TaskTitle className={options.className} title={title.read()} nameShownWhenEmpty={nameShownWhenEmpty.read()} edit={edit.read()} editTitle={editTitle} save={save} saveAndKeepPlace={saveAndKeepPlace} cancel={cancel} ref={(span) => { element = span; }} inputRef={(renderedInput) => { input = renderedInput; }} />
  ), { lifecycleHost: document.body });
  return {
    show: (nextTitle, sessionName) => {
      title.update(nextTitle ?? '');
      nameShownWhenEmpty.update(sessionName);
    },
    save,
    close,
  };
}
