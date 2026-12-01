import { For, Show, onSettled } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { COMMAND_HINT, DEFAULT_TIMEOUT_TEXT, EDITOR_HINT, EDIT_HOOK_TITLE, HOOK_TYPE_OPTIONS, HOOK_TYPES_HINT, NEW_HOOK_TITLE, SHORTCUT_HINT, URL_HINT, eventDescription, matcherHint, takesMatcher } from '../hooks-view-core.ts';
import { ActionStatusLine } from '../ui/ActionStatusLine.tsx';
import { Button } from '../ui/Button.tsx';
import { Checkbox, Radio } from '../ui/Checkbox.tsx';
import { Field } from '../ui/Field.tsx';
import { Select } from '../ui/Select.tsx';
import { TextArea, TextInput } from '../ui/TextInput.tsx';
import { HookEditorProjects } from './HookEditorProjects.tsx';
import { HooksTemplates } from './HooksTemplates.tsx';
import { editDraft, editorKeydown, placeEditor, requestCloseEditor, submitEditor } from './hook-editor-state.ts';
import type { OpenHookEditor } from './hook-editor-state.ts';

export function HookEditor(props: { editor: OpenHookEditor }): JSX.Element {
  let section: HTMLElement | undefined;
  onSettled(() => placeEditor(section));
  return (
    <section ref={(element) => { section = element; }} class="hooks-section hooks-editor">
      <div class="hooks-section-head">
        <h2 class="hooks-section-title">{props.editor.draft.id ? EDIT_HOOK_TITLE : NEW_HOOK_TITLE}</h2>
        <span class="hooks-section-hint">{EDITOR_HINT}</span>
      </div>
      <form class="hooks-form" onKeyDown={editorKeydown} onSubmit={(event) => { event.preventDefault(); void submitEditor(); }}>
        <Show when={!props.editor.draft.id}><HooksTemplates events={props.editor.events} /></Show>
        <Field layout="grid" label="Name"><TextInput value={props.editor.draft.name} placeholder="Lint after edits" onInput={(name) => editDraft({ name })} /></Field>
        <Field layout="grid" label="Event" hint={eventDescription(props.editor.events, props.editor.draft.event)}>
          <Select options={props.editor.events.map((event) => ({ value: event.name, label: event.name }))} value={props.editor.draft.event} onChange={(event) => editDraft({ event })} />
        </Field>
        <Field layout="grid" label="Matcher" hint={matcherHint(props.editor.events, props.editor.draft.event)}>
          <TextInput value={props.editor.draft.matcher} disabled={!takesMatcher(props.editor.events, props.editor.draft.event)} onInput={(matcher) => editDraft({ matcher })} />
        </Field>
        <Field layout="grid" label="Type" hint={HOOK_TYPES_HINT}>
          <div class="hooks-type-row" role="radiogroup">
            <For each={HOOK_TYPE_OPTIONS}>
              {(option) => <Radio name="hooks-type" value={option.value} label={option.label} checked={props.editor.draft.type === option.value} onSelect={() => editDraft({ type: option.value })} />}
            </For>
          </div>
        </Field>
        <div hidden={props.editor.draft.type !== 'command'}>
          <Field layout="grid" label="Command" hint={COMMAND_HINT}><TextArea class="hooks-command" value={props.editor.draft.command} spellcheck={false} onInput={(command) => editDraft({ command })} /></Field>
        </div>
        <div hidden={props.editor.draft.type !== 'http'}>
          <Field layout="grid" label="URL" hint={URL_HINT}><TextInput value={props.editor.draft.url} placeholder="http://127.0.0.1:8080/hook" onInput={(url) => editDraft({ url })} /></Field>
        </div>
        <Field layout="grid" label="Timeout (seconds)" hint={DEFAULT_TIMEOUT_TEXT}>
          <TextInput type="number" class="hooks-timeout" ref={(input) => { input.inputMode = 'numeric'; }} value={props.editor.draft.timeout} min="1" max={String(props.editor.maxTimeoutSec)} onInput={(timeout) => editDraft({ timeout })} />
        </Field>
        <Field layout="grid" label="Projects"><HookEditorProjects projects={props.editor.projects} chosenIds={props.editor.draft.projects} /></Field>
        <Field layout="grid" label=""><Checkbox label="Enabled" checked={props.editor.draft.enabled} onChange={(enabled) => editDraft({ enabled })} /></Field>
        <div class="hooks-editor-footer">
          <ActionStatusLine class="hooks-editor-status" tone={props.editor.status?.tone ?? null} text={props.editor.status?.text ?? ''} />
          <span class="hooks-editor-shortcut">{SHORTCUT_HINT}</span>
          <Button variant="secondary" label="Cancel" action="cancel-hook-edit" onClick={requestCloseEditor} />
          <Button type="submit" variant="primary" label="Save hook" action="save-hook" disabled={props.editor.isSaving} />
        </div>
      </form>
    </section>
  );
}
