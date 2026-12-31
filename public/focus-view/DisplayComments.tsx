import type { JSX } from '@solidjs/web';
import { For, Show, createSignal, untrack, useContext } from 'solid-js';
import type { DisplayCommentDecision, DisplayComments } from '#shared/contracts/display-components.ts';
import { PlanDocument } from '../plan/PlanRender.tsx';
import { parsePlanMarkdown } from '../plan/plan-markdown-core.ts';
import { Button } from '../ui/Button.tsx';
import { Checkbox } from '../ui/Checkbox.tsx';
import { Disclosure } from '../ui/Disclosure.tsx';
import { Pressable } from '../ui/Pressable.tsx';
import { Tag } from '../ui/Tag.tsx';
import { TextArea } from '../ui/TextInput.tsx';
import { DisplaySubmissionStatus } from './DisplayChoices.tsx';
import { commentHeadingOf, commentPartsOf, decisionTagOf, quoteExcerptOf, readableQuoteOf } from './display-comments-core.ts';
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

function CommentQuote(props: { quote: string }): JSX.Element {
  const readableQuote = () => readableQuoteOf(props.quote);
  return (
    <blockquote class="display-comment-quote">
      <Show when={quoteExcerptOf(readableQuote())} fallback={<CommentBody body={readableQuote()} />}>
        {(excerpt) => (
          <Disclosure class="display-comment-fold" summary={<><span class="display-comment-excerpt">{excerpt()}</span><span class="display-comment-unfolded">Full comment</span></>}>
            <CommentBody body={readableQuote()} />
          </Disclosure>
        )}
      </Show>
    </blockquote>
  );
}

interface CommentCardProps {
  draft: CommentDraft;
  position: string;
  decision: DisplayCommentDecision;
  isInteractive: boolean;
  isAnswered: boolean;
  isSending: boolean;
  onDecide: (decision: DisplayCommentDecision) => void;
}

function CommentReply(props: CommentCardProps): JSX.Element {
  const [decisionBeforeEdit, setDecisionBeforeEdit] = createSignal<DisplayCommentDecision | undefined>();
  let editButton: HTMLButtonElement | undefined;
  const body = () => props.decision.body ?? props.draft.body;
  const closeOnEscape = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229) return;
    event.stopPropagation();
    if (body().trim() === '') props.onDecide({ isApproved: decisionBeforeEdit()?.isApproved === true && props.decision.isApproved });
    setDecisionBeforeEdit(undefined);
    requestAnimationFrame(() => editButton?.focus());
  };
  const focusEditor = (editor: HTMLTextAreaElement): void => {
    requestAnimationFrame(() => {
      editor.focus({ preventScroll: true });
      editor.setSelectionRange(editor.value.length, editor.value.length);
    });
  };
  return (
    <Show when={decisionBeforeEdit() && props.isInteractive} fallback={(
      <div class="display-comment-reply">
        <Show when={props.isInteractive}>
          <Pressable ref={(element) => { editButton = element; }} class="display-comment-edit" aria-label={`Edit ${commentHeadingOf(props.draft)}, ${props.position}`} disabled={props.isSending} onClick={() => setDecisionBeforeEdit(props.decision)} />
        </Show>
        <CommentBody body={body()} />
      </div>
    )}>
      <TextArea ref={focusEditor} class="display-comment-editor" label={`Comment text, ${props.position}`} rows={5} spellcheck value={body()} disabled={props.isSending} onInput={(text) => props.onDecide({ isApproved: true, body: text })} onKeyDown={closeOnEscape} />
    </Show>
  );
}

function CommentCard(props: CommentCardProps): JSX.Element {
  const heading = () => commentHeadingOf(props.draft);
  return (
    <li class="display-comment" data-skipped={props.decision.isApproved ? undefined : ''}>
      <div class="display-comment-head">
        <Show when={props.draft.url} fallback={<span class="display-comment-heading">{heading()}</span>}>
          {(url) => <a class="display-comment-heading" href={url()} target="_blank" rel="noopener noreferrer" aria-label={`${heading()}, open thread`}>{heading()}</a>}
        </Show>
        <Show when={props.isInteractive}>
          <Checkbox label="Post" accessibleName={`Post ${heading()}, ${props.position}`} checked={props.decision.isApproved} disabled={props.isSending} onChange={(isApproved) => props.onDecide({ ...props.decision, isApproved })} />
        </Show>
        <Show when={props.isAnswered}><Tag text={decisionTagOf(props.decision).text} tone={decisionTagOf(props.decision).tone} /></Show>
      </div>
      <Show when={props.draft.quote}>{(quote) => <CommentQuote quote={quote()} />}</Show>
      <CommentReply {...props} />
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
          <span class="display-comment-count">{approvedCount()} of {props.element.drafts.length} to post. Click a reply to edit it.</span>
        </div>
        <DisplaySubmissionStatus isSending={isSending()} errorText={errorText()} />
      </Show>
    </section>
  );
}
