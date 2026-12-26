import type { JSX } from '@solidjs/web';
import { For, Show, createSignal } from 'solid-js';
import { isStructuredChoicesElement } from '#shared/contracts/session-displays.ts';
import type { DisplayElement } from '#shared/contracts/session-displays.ts';
import sessionDisplayAnswerAction from '../state/actions/session-display-answer.ts';
import { Button } from '../ui/Button.tsx';
import { Tag } from '../ui/Tag.tsx';
import { TextInput } from '../ui/TextInput.tsx';
import { tagToneOf, textRunsOf } from './display-pane-core.ts';

type ChoicesElement = Extract<DisplayElement, { type: 'choices' }>;
type ChoiceOption = ChoicesElement['options'][number];

function ChoiceLinkedText(props: { text: string }): JSX.Element {
  return (
    <For each={textRunsOf(props.text)}>
      {(run) => (run.kind === 'link' ? <a class="display-link" href={run.href} target="_blank" rel="noopener noreferrer">{run.text}</a> : run.text)}
    </For>
  );
}

function nextSelectedLabels(current: readonly string[], label: string, canSelectMultiple: boolean): string[] {
  if (!canSelectMultiple) return current[0] === label ? [] : [label];
  return current.includes(label) ? current.filter((item) => item !== label) : [...current, label];
}

function sendChoiceAnswer(
  input: { sessionId: string; elementId: string; choices: readonly string[]; note: string },
  callbacks: { onDone: (errorMessage: string) => void },
): void {
  const trimmedNote = input.note.trim();
  sessionDisplayAnswerAction({
    sessionId: input.sessionId,
    elementId: input.elementId,
    choices: input.choices,
    ...(trimmedNote.length > 0 ? { note: trimmedNote } : {}),
  }).then(
    (outcome) => callbacks.onDone(outcome.ok ? '' : (outcome.cause || 'Could not deliver the answer')),
    () => callbacks.onDone('Could not deliver the answer'),
  );
}

function AnsweredSummary(props: { answer: NonNullable<ChoicesElement['answer']> }): JSX.Element {
  return (
    <div class="display-choice-answered">
      <Tag text="Answered" tone={tagToneOf('good')} />
      <span class="display-choice-answered-text">{props.answer.choices.join(', ')}</span>
      <Show when={props.answer.note}>{(note) => <span class="display-choice-answered-note">{note()}</span>}</Show>
    </div>
  );
}

function ChoiceRow(props: { option: ChoiceOption; index: number; isInteractive: boolean; isPicked: boolean; onToggle: () => void }): JSX.Element {
  const handleKeyDown = (event: KeyboardEvent): void => {
    if (!props.isInteractive) return;
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    props.onToggle();
  };
  return (
    <li
      class="display-choice"
      tabindex={props.isInteractive ? 0 : undefined}
      data-recommended={props.option.recommended ? '' : undefined}
      data-interactive={props.isInteractive ? '' : undefined}
      data-selected={props.isPicked ? '' : undefined}
      onClick={props.onToggle}
      onKeyDown={handleKeyDown}
    >
      <span class="display-choice-number">{props.index + 1}</span>
      <span class="display-choice-label">{props.option.label}<Tag text={props.option.recommended ? 'Recommended' : ''} tone="accent" /></span>
      <span class="display-choice-cost">{props.option.cost ?? ''}</span>
      <span class="display-choice-detail" hidden={props.option.detail === undefined}><ChoiceLinkedText text={props.option.detail ?? ''} /></span>
    </li>
  );
}

function ChoiceControls(props: { canWriteNote: boolean; note: string; isSending: boolean; isSubmitDisabled: boolean; errorText: string; onNoteInput: (value: string) => void; onSubmit: () => void }): JSX.Element {
  const handleNoteKeyDown = (event: KeyboardEvent): void => {
    if (event.isComposing || event.keyCode === 229 || event.key !== 'Enter' || props.isSubmitDisabled) return;
    event.preventDefault();
    props.onSubmit();
  };
  return (
    <>
      <div class="display-choice-controls">
        <Show when={props.canWriteNote}>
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
        <Button variant="primary" size="small" label="Send" action="submit-display-answer" disabled={props.isSubmitDisabled} onClick={props.onSubmit} />
      </div>
      <p class="display-choice-error" hidden={props.errorText.length === 0}>{props.errorText}</p>
    </>
  );
}

export function DisplayChoices(props: { sessionId: string | null; elementId: string; element: ChoicesElement }): JSX.Element {
  const [selected, setSelected] = createSignal<string[]>([]);
  const [note, setNote] = createSignal('');
  const [isSending, setIsSending] = createSignal(false);
  const [errorText, setErrorText] = createSignal('');

  const isInteractive = () => isStructuredChoicesElement(props.element) && props.sessionId !== null && props.element.answer === undefined;

  const toggleOption = (label: string): void => {
    if (!isInteractive() || isSending()) return;
    setErrorText('');
    setSelected(nextSelectedLabels(selected(), label, props.element.allowMultiple === true));
  };

  const submitAnswer = (): void => {
    const sessionId = props.sessionId;
    const choices = selected();
    if (!isInteractive() || sessionId === null || choices.length === 0 || isSending()) return;
    setIsSending(true);
    setErrorText('');
    sendChoiceAnswer({ sessionId, elementId: props.elementId, choices, note: note() }, {
      onDone: (message) => { setIsSending(false); setErrorText(message); },
    });
  };

  return (
    <div class="display-choices-block">
      <Show when={props.element.prompt}>{(prompt) => <h4 class="display-choice-prompt">{prompt()}</h4>}</Show>
      <Show when={props.element.context}>{(context) => <p class="display-choice-context"><ChoiceLinkedText text={context()} /></p>}</Show>
      <ol class="display-choices">
        <For each={props.element.options}>
          {(option, optionIndex) => (
            <ChoiceRow
              option={option}
              index={optionIndex()}
              isInteractive={isInteractive()}
              isPicked={props.element.answer?.choices.includes(option.label) ?? selected().includes(option.label)}
              onToggle={() => toggleOption(option.label)}
            />
          )}
        </For>
      </ol>
      <Show when={props.element.answer}>{(answer) => <AnsweredSummary answer={answer()} />}</Show>
      <Show when={isInteractive()}>
        <ChoiceControls
          canWriteNote={props.element.allowNote === true}
          note={note()}
          isSending={isSending()}
          isSubmitDisabled={selected().length === 0 || isSending()}
          errorText={errorText()}
          onNoteInput={setNote}
          onSubmit={submitAnswer}
        />
      </Show>
    </div>
  );
}
