import type { JSX } from '@solidjs/web';
import { For, Show, createSignal } from 'solid-js';
import { isStructuredChoicesElement } from '#shared/contracts/session-displays.ts';
import type { DisplayElement } from '#shared/contracts/session-displays.ts';
import type { TerminalPrompt } from '#shared/contracts/terminal-prompt.ts';
import answerTerminalPromptAction from '../state/actions/answer-terminal-prompt.ts';
import sessionDisplayAnswerAction from '../state/actions/session-display-answer.ts';
import { ActionStatusLine } from '../ui/ActionStatusLine.tsx';
import { Button } from '../ui/Button.tsx';
import { Pressable } from '../ui/Pressable.tsx';
import { Tag } from '../ui/Tag.tsx';
import { TextInput } from '../ui/TextInput.tsx';
import { LinkedText } from './DisplayLinkedText.tsx';
import { isChoiceDetailShown, shownChoiceLabelOf, tagToneOf } from './display-pane-core.ts';

type ChoicesElement = Extract<DisplayElement, { type: 'choices' }>;
type ChoiceOption = ChoicesElement['options'][number];

function nextSelectedLabels(current: readonly string[], label: string, canSelectMultiple: boolean): string[] {
  if (!canSelectMultiple) return current[0] === label ? [] : [label];
  return current.includes(label) ? current.filter((item) => item !== label) : [...current, label];
}

function sendChoiceAnswer(
  input: { sessionId: string; terminalOptions?: readonly string[]; elementId: string; choices: readonly string[]; note: string },
  callbacks: { onDone: (errorMessage: string) => void },
): void {
  const trimmedNote = input.note.trim();
  const label = input.choices[0];
  const delivery = input.terminalOptions ? answerTerminalPromptAction({
    id: input.sessionId,
    promptId: input.elementId,
    answer: { kind: 'option', optionIndex: input.terminalOptions.indexOf(label), label },
  }) : sessionDisplayAnswerAction({
    sessionId: input.sessionId,
    elementId: input.elementId,
    choices: input.choices,
    ...(trimmedNote.length > 0 ? { note: trimmedNote } : {}),
  });
  delivery.then(
    (outcome) => callbacks.onDone(outcome.ok ? '' : (outcome.cause || 'Could not deliver the answer')),
    () => callbacks.onDone('Could not deliver the answer'),
  );
}

function AnsweredSummary(props: { answer: NonNullable<ChoicesElement['answer']>; options: readonly ChoiceOption[] }): JSX.Element {
  return (
    <div class="display-choice-answered">
      <Tag text="Sent to agent" tone={tagToneOf('good')} />
      <span class="display-choice-answered-text">{props.answer.choices.map((label) => shownChoiceLabelOf(props.options.find((option) => option.label === label) ?? { label })).join(', ')}</span>
      <Show when={props.answer.note}>{(note) => <span class="display-choice-answered-note">{note()}</span>}</Show>
    </div>
  );
}

function ChoiceRow(props: {
  option: ChoiceOption;
  isInteractive: boolean;
  isMultiple: boolean;
  isPicked: boolean;
  isAnswered: boolean;
  isSending: boolean;
  isDetailShown: boolean;
  onToggle: () => void;
}): JSX.Element {
  return (
    <li
      class="display-choice"
      data-recommended={props.option.recommended ? '' : undefined}
      data-interactive={props.isInteractive ? '' : undefined}
      data-selected={props.isPicked ? '' : undefined}
      data-muted={props.isAnswered && !props.isPicked ? '' : undefined}
    >
      <Pressable
        class="display-choice-trigger"
        role={props.isMultiple ? 'checkbox' : 'radio'}
        aria-checked={props.isPicked ? 'true' : 'false'}
        disabled={!props.isInteractive || props.isSending}
        onClick={props.onToggle}
      >
        <span class="display-choice-indicator" data-kind={props.isMultiple ? 'checkbox' : 'radio'} aria-hidden="true" />
        <span class="display-choice-label">{shownChoiceLabelOf(props.option)}<Tag text={props.option.recommended ? 'Recommended' : ''} tone="accent" /></span>
        <span class="display-choice-cost">{props.option.cost ?? ''}</span>
      </Pressable>
      <span class="display-choice-detail" hidden={props.option.detail === undefined || !props.isDetailShown}><LinkedText text={props.option.detail ?? ''} /></span>
    </li>
  );
}

export function DisplaySubmissionStatus(props: { isSending: boolean; errorText: string }): JSX.Element {
  return (
    <div class="display-submission-status">
      <ActionStatusLine class="display-submission-message" tone={props.isSending ? 'busy' : 'error'} text={props.isSending ? 'Sending to agent' : props.errorText} />
    </div>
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
            class="display-choice-note-input"
            label="Optional note"
            placeholder="Optional note"
            value={props.note}
            disabled={props.isSending}
            onInput={props.onNoteInput}
            onKeyDown={handleNoteKeyDown}
          />
        </Show>
        <Button variant="primary" label="Send to agent" action="submit-display-answer" disabled={props.isSubmitDisabled} onClick={props.onSubmit} />
      </div>
      <DisplaySubmissionStatus isSending={props.isSending} errorText={props.errorText} />
    </>
  );
}

export function TerminalQuestion(props: { sessionId: string; prompt: Extract<TerminalPrompt, { kind: 'question' }> }): JSX.Element {
  return (
    <section class="display-card" aria-label="Waiting for your answer">
      <h3 class="display-card-title">Waiting for your answer</h3>
      <OpenChoices
        sessionId={props.sessionId}
        elementId={props.prompt.promptId}
        terminalOptions={props.prompt.options}
        element={{ type: 'choices', prompt: props.prompt.question, options: props.prompt.options.map((label) => ({ label })) }}
      />
    </section>
  );
}

function OpenChoices(props: { terminalOptions?: readonly string[]; sessionId: string | null; elementId: string; element: ChoicesElement }): JSX.Element {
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
    sendChoiceAnswer({ sessionId, terminalOptions: props.terminalOptions, elementId: props.elementId, choices, note: note() }, {
      onDone: (message) => { setIsSending(false); setErrorText(message); },
    });
  };

  const pickedLabels = () => props.element.answer?.choices ?? selected();
  return (
    <div class="display-choices-block">
      <Show when={props.element.prompt}>{(prompt) => <h4 class="display-choice-prompt">{prompt()}</h4>}</Show>
      <Show when={props.element.context}>{(context) => <p class="display-choice-context"><LinkedText text={context()} /></p>}</Show>
      <ol class="display-choices">
        <For each={props.element.options}>
          {(option) => (
            <ChoiceRow
              option={option}
              isInteractive={isInteractive()}
              isMultiple={props.element.allowMultiple === true}
              isPicked={props.element.answer?.choices.includes(option.label) ?? selected().includes(option.label)}
              isAnswered={props.element.answer !== undefined}
              isSending={isSending()}
              isDetailShown={isChoiceDetailShown(option, pickedLabels())}
              onToggle={() => toggleOption(option.label)}
            />
          )}
        </For>
      </ol>
      <Show when={props.element.answer}>{(answer) => <AnsweredSummary answer={answer()} options={props.element.options} />}</Show>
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

export function DisplayChoices(props: { sessionId: string | null; elementId: string; element: ChoicesElement; isCompactWhenAnswered?: boolean }): JSX.Element {
  return (
    <Show when={props.isCompactWhenAnswered === true && props.element.answer} fallback={<OpenChoices sessionId={props.sessionId} elementId={props.elementId} element={props.element} />}>
      {(answer) => (
        <div class="display-choices-block" data-compact="">
          <Show when={props.element.prompt}>{(prompt) => <h4 class="display-choice-prompt">{prompt()}</h4>}</Show>
          <AnsweredSummary answer={answer()} options={props.element.options} />
        </div>
      )}
    </Show>
  );
}
