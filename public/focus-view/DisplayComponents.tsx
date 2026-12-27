import type { JSX } from '@solidjs/web';
import { For, Match, Show, Switch, createSignal } from 'solid-js';
import type { DisplayChecklist, DisplayConfirm, DisplayForm, DisplayFormField, DisplayKv, DisplaySubmission } from '#shared/contracts/display-components.ts';
import type { DisplayElement } from '#shared/contracts/session-displays.ts';
import sessionDisplayAnswerAction from '../state/actions/session-display-answer.ts';
import { Button } from '../ui/Button.tsx';
import { Checkbox } from '../ui/Checkbox.tsx';
import { CopyButton } from '../ui/CopyButton.tsx';
import { Meter } from '../ui/Meter.tsx';
import { Select } from '../ui/Select.tsx';
import { Switch as ToggleSwitch } from '../ui/Switch.tsx';
import { Tag } from '../ui/Tag.tsx';
import { TextInput } from '../ui/TextInput.tsx';
import { displayCellText, tagToneOf } from './display-pane-core.ts';

type FormFieldValue = string | number | boolean;

type SubmissionState = { phase: 'idle' | 'sending'; error: string };

const IDLE_SUBMISSION: SubmissionState = { phase: 'idle', error: '' };

function sendSubmission(
  input: { sessionId: string; elementId: string; submission: DisplaySubmission },
  onDone: (errorMessage: string) => void,
): void {
  sessionDisplayAnswerAction({
    sessionId: input.sessionId,
    elementId: input.elementId,
    submission: input.submission,
  }).then(
    (outcome) => onDone(outcome.ok ? '' : (outcome.cause || 'Could not deliver the response')),
    () => onDone('Could not deliver the response'),
  );
}

function checklistTagTone(status: DisplayChecklist['items'][number]['status']): ReturnType<typeof tagToneOf> {
  if (status === 'done') return tagToneOf('good');
  if (status === 'blocked') return tagToneOf('bad');
  if (status === 'doing') return 'accent';
  return 'neutral';
}

function initialFormValuesOf(fields: readonly DisplayFormField[]): Record<string, FormFieldValue> {
  const values: Record<string, FormFieldValue> = {};
  for (const field of fields) {
    if (field.defaultValue !== undefined) {
      values[field.name] = field.defaultValue;
      continue;
    }
    if (field.kind === 'toggle') {
      values[field.name] = false;
      continue;
    }
    if (field.kind === 'select') {
      values[field.name] = field.options?.[0] ?? '';
      continue;
    }
    values[field.name] = '';
  }
  return values;
}

function serializedFormValues(fields: readonly DisplayFormField[], draft: Readonly<Record<string, FormFieldValue>>): Record<string, FormFieldValue> {
  const payload: Record<string, FormFieldValue> = {};
  for (const field of fields) {
    const raw = Object.hasOwn(draft, field.name) ? draft[field.name] : undefined;
    if (field.kind === 'number') {
      if (typeof raw === 'number' && Number.isFinite(raw)) {
        payload[field.name] = raw;
        continue;
      }
      if (typeof raw === 'string' && raw.trim().length > 0) {
        const parsed = Number(raw);
        payload[field.name] = Number.isFinite(parsed) ? parsed : raw;
        continue;
      }
      payload[field.name] = '';
      continue;
    }
    if (field.kind === 'toggle') {
      payload[field.name] = raw === true;
      continue;
    }
    payload[field.name] = typeof raw === 'string' ? raw : '';
  }
  return payload;
}

function DisplayKvView(props: { element: DisplayKv }): JSX.Element {
  return (
    <section class="display-kv-block" aria-label={props.element.title}>
      <Show when={props.element.title}>{(title) => <h4 class="display-comp-title">{title()}</h4>}</Show>
      <dl class="display-kv">
        <For each={props.element.rows}>
          {(row) => (
            <div class="display-kv-row">
              <dt class="display-kv-key">{row.key}</dt>
              <dd class="display-kv-value" data-tone={row.tone}>
                <span class="display-kv-text">{displayCellText(row.value)}</span>
                <Show when={row.copyable === true}>
                  <CopyButton size="small" variant="quiet" action="copy-display-kv" accessibleLabel={`Copy ${row.key}`} text={() => displayCellText(row.value)} />
                </Show>
              </dd>
            </div>
          )}
        </For>
      </dl>
    </section>
  );
}

function ConfirmControls(props: {
  element: DisplayConfirm;
  note: string;
  isSending: boolean;
  errorText: string;
  onNoteInput: (value: string) => void;
  onDecide: (isConfirmed: boolean) => void;
}): JSX.Element {
  const handleNoteKeyDown = (event: KeyboardEvent): void => {
    if (event.isComposing || event.keyCode === 229 || event.key !== 'Enter' || props.isSending) return;
    event.preventDefault();
    props.onDecide(true);
  };
  return (
    <>
      <div class="display-confirm-controls">
        <Show when={props.element.allowNote === true}>
          <TextInput
            size="small"
            class="display-choice-note-input"
            label="Optional note"
            placeholder="Optional note"
            value={props.note}
            disabled={props.isSending}
            onInput={props.onNoteInput}
            onKeyDown={handleNoteKeyDown}
          />
        </Show>
        <div class="display-confirm-actions">
          <Button variant="secondary" size="small" label={props.element.cancelLabel ?? 'Cancel'} action="cancel-display-confirm" disabled={props.isSending} onClick={() => props.onDecide(false)} />
          <Button variant={props.element.tone === 'bad' ? 'danger' : 'primary'} size="small" label={props.element.confirmLabel} action="accept-display-confirm" disabled={props.isSending} onClick={() => props.onDecide(true)} />
        </div>
      </div>
      <p class="display-choice-error" hidden={props.errorText.length === 0}>{props.errorText}</p>
    </>
  );
}

function DisplayConfirmView(props: { sessionId: string | null; elementId: string; element: DisplayConfirm }): JSX.Element {
  const [note, setNote] = createSignal('');
  const [submission, setSubmission] = createSignal<SubmissionState>(IDLE_SUBMISSION);
  const isInteractive = () => props.sessionId !== null && props.element.outcome === undefined;
  const isSending = () => submission().phase === 'sending';

  const decide = (isConfirmed: boolean): void => {
    const sessionId = props.sessionId;
    if (!isInteractive() || sessionId === null || isSending()) return;
    setSubmission({ phase: 'sending', error: '' });
    const trimmedNote = note().trim();
    sendSubmission(
      { sessionId, elementId: props.elementId, submission: { kind: 'confirm', confirmed: isConfirmed, ...(trimmedNote.length > 0 ? { note: trimmedNote } : {}) } },
      (message) => { setSubmission({ phase: 'idle', error: message }); },
    );
  };

  return (
    <section class="display-confirm" data-tone={props.element.tone ?? 'neutral'} aria-label={props.element.title}>
      <h4 class="display-comp-title">{props.element.title}</h4>
      <p class="display-comp-prompt">{props.element.prompt}</p>
      <Show when={props.element.consequences}>
        {(consequences) => <ul class="display-confirm-consequences"><For each={consequences()}>{(line) => <li>{line}</li>}</For></ul>}
      </Show>
      <Show when={props.element.outcome}>
        {(outcome) => (
          <div class="display-choice-answered">
            <Tag text={outcome().confirmed ? props.element.confirmLabel : (props.element.cancelLabel ?? 'Cancelled')} tone={outcome().confirmed ? tagToneOf('good') : 'neutral'} />
            <span class="display-choice-answered-text">Sent to agent</span>
            <Show when={outcome().note}>{(savedNote) => <span class="display-choice-answered-note">{savedNote()}</span>}</Show>
          </div>
        )}
      </Show>
      <Show when={isInteractive()}>
        <ConfirmControls element={props.element} note={note()} isSending={isSending()} errorText={submission().error} onNoteInput={setNote} onDecide={decide} />
      </Show>
    </section>
  );
}

function ChecklistItemRow(props: {
  item: DisplayChecklist['items'][number];
  isInteractive: boolean;
  isChecked: boolean;
  isSending: boolean;
  onToggle: (isChecked: boolean) => void;
}): JSX.Element {
  return (
    <li class="display-checklist-item" data-status={props.item.status}>
      <Show
        when={props.isInteractive}
        fallback={(
          <div class="display-checklist-static">
            <Tag text={props.item.status} tone={checklistTagTone(props.item.status)} />
            <span class="display-checklist-label">{props.item.label}</span>
          </div>
        )}
      >
        <Checkbox label={props.item.label} checked={props.isChecked} disabled={props.isSending} onChange={props.onToggle} />
      </Show>
      <Show when={props.item.detail}>{(detail) => <p class="display-checklist-detail">{detail()}</p>}</Show>
    </li>
  );
}

function DisplayChecklistView(props: { sessionId: string | null; elementId: string; element: DisplayChecklist }): JSX.Element {
  const [checkedIds, setCheckedIds] = createSignal<string[]>(
    props.element.items.filter((item) => item.status === 'done').map((item) => item.id),
  );
  const [submission, setSubmission] = createSignal<SubmissionState>(IDLE_SUBMISSION);

  const isInteractive = () => props.element.interactive === true && props.sessionId !== null && props.element.submission === undefined;
  const isSending = () => submission().phase === 'sending';
  const doneCount = () => (isInteractive() ? checkedIds().length : props.element.items.filter((item) => item.status === 'done').length);
  const totalCount = () => props.element.items.length;

  const toggleItem = (itemId: string, isChecked: boolean): void => {
    setSubmission(IDLE_SUBMISSION);
    setCheckedIds((current) => (isChecked ? [...new Set([...current, itemId])] : current.filter((id) => id !== itemId)));
  };

  const submitChecklist = (): void => {
    const sessionId = props.sessionId;
    if (!isInteractive() || sessionId === null || isSending()) return;
    setSubmission({ phase: 'sending', error: '' });
    sendSubmission(
      { sessionId, elementId: props.elementId, submission: { kind: 'checklist', checkedIds: checkedIds() } },
      (message) => { setSubmission({ phase: 'idle', error: message }); },
    );
  };

  return (
    <section class="display-checklist" aria-label={props.element.title}>
      <div class="display-checklist-head">
        <Show when={props.element.title}>{(title) => <h4 class="display-comp-title">{title()}</h4>}</Show>
        <span class="display-checklist-count">{doneCount()}/{totalCount()} done</span>
      </div>
      <Meter value={totalCount() === 0 ? 0 : doneCount() / totalCount()} label={props.element.title ?? 'Checklist progress'} valueText={`${doneCount()} of ${totalCount()}`} thickness="thin" />
      <ul class="display-checklist-items">
        <For each={props.element.items}>
          {(item) => <ChecklistItemRow item={item} isInteractive={isInteractive()} isChecked={checkedIds().includes(item.id)} isSending={isSending()} onToggle={(isChecked) => toggleItem(item.id, isChecked)} />}
        </For>
      </ul>
      <Show when={props.element.submission}>
        {(submitted) => (
          <div class="display-choice-answered">
            <Tag text="Sent to agent" tone={tagToneOf('good')} />
            <span class="display-choice-answered-text">{submitted().checkedIds.length}/{totalCount()} checked</span>
          </div>
        )}
      </Show>
      <Show when={isInteractive()}>
        <div class="display-choice-controls">
          <Button variant="primary" size="small" label="Send to agent" action="submit-display-checklist" disabled={isSending()} onClick={submitChecklist} />
          <span class="display-picker-status" hidden={!isSending()}>Sending to agent</span>
        </div>
        <p class="display-choice-error" hidden={submission().error.length === 0}>{submission().error}</p>
      </Show>
    </section>
  );
}

function FormFieldControl(props: { field: DisplayFormField; value: FormFieldValue; isSending: boolean; onChange: (value: FormFieldValue) => void; onEnter: () => void }): JSX.Element {
  const handleKeyDown = (event: KeyboardEvent): void => {
    if (event.isComposing || event.keyCode === 229 || event.key !== 'Enter' || props.isSending) return;
    event.preventDefault();
    props.onEnter();
  };
  return (
    <Switch>
      <Match when={props.field.kind === 'toggle'}>
        <div class="display-form-toggle-row">
          <span class="display-form-label">{props.field.label}</span>
          <ToggleSwitch label={props.field.label} checked={props.value === true} disabled={props.isSending} onChange={(isChecked) => props.onChange(isChecked)} />
        </div>
      </Match>
      <Match when={props.field.kind === 'select'}>
        <div class="display-form-field">
          <span class="display-form-label">{props.field.label}</span>
          <Select size="small" label={props.field.label} options={(props.field.options ?? []).map((option) => ({ value: option, label: option }))} value={typeof props.value === 'string' ? props.value : ''} disabled={props.isSending} onChange={(value) => props.onChange(value)} />
        </div>
      </Match>
      <Match when={props.field.kind === 'number'}>
        <div class="display-form-field">
          <span class="display-form-label">{props.field.label}</span>
          <TextInput size="small" type="number" label={props.field.label} min={props.field.min === undefined ? undefined : String(props.field.min)} max={props.field.max === undefined ? undefined : String(props.field.max)} value={typeof props.value === 'number' || typeof props.value === 'string' ? String(props.value) : ''} disabled={props.isSending} onInput={(value) => props.onChange(value)} onKeyDown={handleKeyDown} />
        </div>
      </Match>
      <Match when={props.field.kind === 'text'}>
        <div class="display-form-field">
          <span class="display-form-label">{props.field.label}</span>
          <TextInput size="small" label={props.field.label} placeholder={props.field.placeholder} value={typeof props.value === 'string' ? props.value : ''} disabled={props.isSending} onInput={(value) => props.onChange(value)} onKeyDown={handleKeyDown} />
        </div>
      </Match>
    </Switch>
  );
}

function FormSubmittedSummary(props: { fields: readonly DisplayFormField[]; values: Readonly<Record<string, FormFieldValue>> }): JSX.Element {
  return (
    <>
      <dl class="display-kv">
        <For each={props.fields}>
          {(field) => (
            <div class="display-kv-row">
              <dt class="display-kv-key">{field.label}</dt>
              <dd class="display-kv-value"><span class="display-kv-text">{String(Object.hasOwn(props.values, field.name) ? (props.values[field.name] ?? '') : '')}</span></dd>
            </div>
          )}
        </For>
      </dl>
      <div class="display-choice-answered"><Tag text="Sent to agent" tone={tagToneOf('good')} /></div>
    </>
  );
}

function DisplayFormView(props: { sessionId: string | null; elementId: string; element: DisplayForm }): JSX.Element {
  const [draft, setDraft] = createSignal<Record<string, FormFieldValue>>(initialFormValuesOf(props.element.fields));
  const [submission, setSubmission] = createSignal<SubmissionState>(IDLE_SUBMISSION);
  const isInteractive = () => props.sessionId !== null && props.element.submission === undefined;
  const isSending = () => submission().phase === 'sending';

  const updateField = (name: string, value: FormFieldValue): void => {
    setSubmission(IDLE_SUBMISSION);
    setDraft((current) => ({ ...current, [name]: value }));
  };

  const submitForm = (): void => {
    const sessionId = props.sessionId;
    if (!isInteractive() || sessionId === null || isSending()) return;
    setSubmission({ phase: 'sending', error: '' });
    sendSubmission(
      { sessionId, elementId: props.elementId, submission: { kind: 'form', values: serializedFormValues(props.element.fields, draft()) } },
      (message) => { setSubmission({ phase: 'idle', error: message }); },
    );
  };

  return (
    <section class="display-form" aria-label={props.element.title}>
      <Show when={props.element.title}>{(title) => <h4 class="display-comp-title">{title()}</h4>}</Show>
      <Show when={props.element.description}>{(description) => <p class="display-comp-prompt">{description()}</p>}</Show>
      <Show
        when={props.element.submission}
        fallback={(
          <Show when={isInteractive()}>
            <div class="display-form-fields">
              <For each={props.element.fields}>
                {(field) => <FormFieldControl field={field} value={Object.hasOwn(draft(), field.name) ? (draft()[field.name] ?? '') : ''} isSending={isSending()} onChange={(value) => updateField(field.name, value)} onEnter={submitForm} />}
              </For>
            </div>
            <div class="display-choice-controls">
              <Button variant="primary" size="small" label={props.element.submitLabel ?? 'Send to agent'} action="submit-display-form" disabled={isSending()} onClick={submitForm} />
              <span class="display-picker-status" hidden={!isSending()}>Sending to agent</span>
            </div>
            <p class="display-choice-error" hidden={submission().error.length === 0}>{submission().error}</p>
          </Show>
        )}
      >
        {(submitted) => <FormSubmittedSummary fields={props.element.fields} values={submitted().values} />}
      </Show>
    </section>
  );
}

export function DisplayComponentView(props: { sessionId: string | null; elementId: string; element: DisplayElement | undefined }): JSX.Element {
  return (
    <For each={[props.elementId]} keyed={(id) => id}>
      {(elementId) => (
        <Switch>
          <Match when={props.element?.type === 'kv' ? props.element : undefined}>{(kv) => <DisplayKvView element={kv()} />}</Match>
          <Match when={props.element?.type === 'confirm' ? props.element : undefined}>{(confirm) => <DisplayConfirmView sessionId={props.sessionId} elementId={elementId()} element={confirm()} />}</Match>
          <Match when={props.element?.type === 'checklist' ? props.element : undefined}>{(checklist) => <DisplayChecklistView sessionId={props.sessionId} elementId={elementId()} element={checklist()} />}</Match>
          <Match when={props.element?.type === 'form' ? props.element : undefined}>{(form) => <DisplayFormView sessionId={props.sessionId} elementId={elementId()} element={form()} />}</Match>
        </Switch>
      )}
    </For>
  );
}
