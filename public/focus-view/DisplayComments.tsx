import type { JSX } from '@solidjs/web';
import { For, Show, createSignal, untrack, useContext } from 'solid-js';
import type { DisplayCommentDecision, DisplayComments } from '#shared/contracts/display-components.ts';
import { PlanDocument } from '../plan/PlanRender.tsx';
import { parsePlanMarkdown } from '../plan/plan-markdown-core.ts';
import { Button } from '../ui/Button.tsx';
import { Checkbox } from '../ui/Checkbox.tsx';
import { Disclosure } from '../ui/Disclosure.tsx';
import { Tag } from '../ui/Tag.tsx';
import { TextArea } from '../ui/TextInput.tsx';
import { DisplaySubmissionStatus } from './DisplayChoices.tsx';
import { commentHeadingOf, commentPartsOf, decisionTagOf } from './display-comments-core.ts';
import { sendSubmission } from './display-submission.ts';
import { ShownViewAtContext, commentSetKeyOf, dropUnsentDecisions, keepUnsentDecisions, unsentDecisionsOf } from './unsent-comment-decisions.ts';

type CommentDraft = DisplayComments['drafts'][number];

const APPROVED: DisplayCommentDecision = { isApproved: true };

function CommentBody(props: { body: string }): JSX.Element {
  return (
    <div class="display-comment-body">
      <For each={commentPartsOf(props.body)} keyed={false}>
        {(part) => {
          const folded = () => {
            const shown = part();
            return shown.kind === 'folded' ? shown : undefined;
          };
          return (
            <Show when={folded()} fallback={<PlanDocument blocks={parsePlanMarkdown(part().text)} />}>
              {(details) => <Disclosure class="display-detail" summary={details().summary}><PlanDocument blocks={parsePlanMarkdown(details().text)} /></Disclosure>}
            </Show>
          );
        }}
      </For>
    </div>
  );
}

function CommentCard(props: {
  draft: CommentDraft;
  position: string;
  decision: DisplayCommentDecision;
  isInteractive: boolean;
  isAnswered: boolean;
  isSending: boolean;
  onDecide: (decision: DisplayCommentDecision) => void;
}): JSX.Element {
  const [isEditing, setIsEditing] = createSignal(false);
  const heading = () => commentHeadingOf(props.draft);
  const body = () => props.decision.body ?? props.draft.body;
  const isEdited = () => body() !== props.draft.body;
  const isEditorShown = () => isEditing() && props.isInteractive;
  return (
    <li class="display-comment" data-skipped={props.decision.isApproved ? undefined : ''}>
      <div class="display-comment-head">
        <Show when={props.isInteractive} fallback={<span class="display-comment-heading">{heading()}</span>}>
          <Checkbox
            label={<span class="display-comment-heading">{heading()}</span>}
            accessibleName={`Post ${heading()}, ${props.position}`}
            checked={props.decision.isApproved}
            disabled={props.isSending}
            onChange={(isApproved) => props.onDecide({ ...props.decision, isApproved })}
          />
        </Show>
        <Show when={props.isAnswered}><Tag text={decisionTagOf(props.decision).text} tone={decisionTagOf(props.decision).tone} /></Show>
        <Show when={props.draft.url}>{(url) => <a class="display-link display-comment-thread" href={url()} target="_blank" rel="noopener noreferrer">Open thread</a>}</Show>
      </div>
      <Show when={props.draft.quote}>{(quote) => <blockquote class="display-comment-quote"><PlanDocument blocks={parsePlanMarkdown(quote())} /></blockquote>}</Show>
      <Show when={isEditorShown()} fallback={<CommentBody body={body()} />}>
        <TextArea class="display-comment-editor" label={`Comment text, ${props.position}`} rows={5} spellcheck value={body()} disabled={props.isSending} onInput={(text) => props.onDecide({ isApproved: true, body: text })} />
      </Show>
      <Show when={props.isInteractive}>
        <div class="display-comment-actions">
          <Button variant="secondary" label="Edit" ariaLabel={`Edit ${heading()}, ${props.position}`} ariaPressed={isEditing() ? 'true' : 'false'} action="edit-display-comment" disabled={props.isSending} onClick={() => setIsEditing(!isEditing())} />
          <Button variant="quiet" label="Undo edit" action="undo-display-comment" hidden={!isEdited()} disabled={props.isSending} onClick={() => props.onDecide({ isApproved: props.decision.isApproved })} />
        </div>
      </Show>
    </li>
  );
}

export function DisplayCommentsView(props: { sessionId: string | null; elementId: string; element: DisplayComments }): JSX.Element {
  const shownAt = useContext(ShownViewAtContext);
  const setKey = () => commentSetKeyOf(props.sessionId, shownAt(), props.elementId);
  const [decisions, setDecisions] = createSignal<ReadonlyMap<number, DisplayCommentDecision>>(untrack(() => unsentDecisionsOf(setKey())));
  const [isSending, setIsSending] = createSignal(false);
  const [errorText, setErrorText] = createSignal('');

  const isInteractive = () => props.sessionId !== null && props.element.outcome === undefined;
  const decisionAt = (draftIndex: number) => props.element.outcome?.decisions[draftIndex] ?? decisions().get(draftIndex) ?? APPROVED;
  const shownDecisions = () => props.element.drafts.map((_, draftIndex) => decisionAt(draftIndex));
  const approvedCount = () => shownDecisions().filter((decision) => decision.isApproved).length;

  const decide = (draftIndex: number, decision: DisplayCommentDecision): void => {
    setErrorText('');
    const next = new Map(unsentDecisionsOf(setKey())).set(draftIndex, decision);
    keepUnsentDecisions(setKey(), next);
    setDecisions(next);
  };

  const submit = (): void => {
    const sessionId = props.sessionId;
    if (!isInteractive() || sessionId === null || isSending()) return;
    const sentKey = setKey();
    setIsSending(true);
    setErrorText('');
    sendSubmission({ sessionId, elementId: props.elementId, submission: { kind: 'comments', shownAt: shownAt(), decisions: shownDecisions() } }, (message) => {
      if (message === '') dropUnsentDecisions(sentKey);
      setIsSending(false);
      setErrorText(message);
    });
  };

  return (
    <section class="display-comments" aria-label="Drafted comments">
      <ol class="display-comment-list">
        <For each={props.element.drafts} keyed={false}>
          {(draft, draftIndex) => (
            <CommentCard
              draft={draft()}
              position={`${draftIndex + 1} of ${props.element.drafts.length}`}
              decision={decisionAt(draftIndex)}
              isInteractive={isInteractive()}
              isAnswered={props.element.outcome !== undefined}
              isSending={isSending()}
              onDecide={(decision) => decide(draftIndex, decision)}
            />
          )}
        </For>
      </ol>
      <Show when={props.element.outcome}><div><Tag text="Sent to agent" tone="accent" /></div></Show>
      <Show when={isInteractive()}>
        <div class="display-choice-controls">
          <Button variant="primary" label="Send to agent" action="submit-display-comments" disabled={isSending()} onClick={submit} />
          <span class="display-comment-count">{approvedCount()} of {props.element.drafts.length} to post</span>
        </div>
        <DisplaySubmissionStatus isSending={isSending()} errorText={errorText()} />
      </Show>
    </section>
  );
}
