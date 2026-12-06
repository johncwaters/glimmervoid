import type { OpenBoardAsk } from '#shared/contracts/control/board-session-messages.ts';
import boardAskAnswerAction from '../state/actions/board-ask-answer.ts';
import type { ActionFailure } from '../state/define-action.ts';
import { el } from '../dom-helpers.ts';
import { button } from '../ui/button.ts';
import { questionCardOf } from '../chat/chat-cards.ts';
import type { QuestionCardModel } from '../chat/chat-cards.ts';
import { withoutRecommendedMark } from '#shared/question-answer-text.ts';
import { CHAT_SEND_MAX_CHARS } from '#shared/contracts/control/session-messages.ts';
import type { Camera } from '../whiteboard/board-gl-renderer.ts';

const BOARD_QUESTION_TOPIC = 'Board question';
const CARD_RING_COVER = 5;
const NOT_SENT_TEXT = 'The answer was not sent.';

function answerFailureText(failure: ActionFailure): string {
  const reply = failure.refusedReply;
  if (reply === null) return `Could not confirm the answer was sent: ${failure.cause}`;
  return reply.type === 'board-ask-answer-result' ? reply.error ?? NOT_SENT_TEXT : NOT_SENT_TEXT;
}

export interface AskCards {
  element: HTMLElement;
  paint(boardId: string | null, asks: readonly OpenBoardAsk[], camera: Camera): OpenBoardAsk[];
  place(camera: Camera): void;
}

interface ShownAskCard {
  card: HTMLElement;
  rect: OpenBoardAsk['rect'];
  askText: string;
}

export function asksOfSessions(openAsks: readonly OpenBoardAsk[], sessionIds: ReadonlySet<string>): OpenBoardAsk[] {
  return openAsks.filter((shown) => shown.askerSessionIds.some((sessionId) => sessionIds.has(sessionId)));
}

function answerFormOf(onSubmit: (answer: string) => void): { form: HTMLFormElement; answerInput: HTMLInputElement; sendButton: HTMLButtonElement; failure: HTMLElement } {
  const form = el('form', 'bs-ask-foot');
  const answerInput = el('input', 'chat-card-message');
  answerInput.type = 'text';
  answerInput.maxLength = CHAT_SEND_MAX_CHARS;
  answerInput.placeholder = 'Your answer';
  answerInput.setAttribute('aria-label', 'Your answer');
  const sendButton = button({ variant: 'secondary', textCase: 'sentence', label: 'Send answer', action: 'board-ask-send', disabled: true });
  sendButton.type = 'submit';
  const answerRow = el('div', 'bs-ask-row');
  answerRow.append(answerInput, sendButton);
  const failure = el('p', 'bs-ask-failure');
  failure.setAttribute('role', 'status');
  form.append(answerRow, failure);
  answerInput.addEventListener('input', () => {
    sendButton.disabled = answerInput.value.trim().length === 0;
  });
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const answer = answerInput.value.trim();
    if (answer.length === 0) return;
    onSubmit(answer);
  });
  return { form, answerInput, sendButton, failure };
}

function stepOf(shown: OpenBoardAsk, directorAnswer: OpenBoardAsk['ask']['directorAnswer']): string | undefined {
  if (directorAnswer !== null) return `Director, from ${directorAnswer.source}`;
  if (shown.ask.alsoAskedBy.length > 0) return shown.ask.alsoAskedBy.map((also) => also.question).join(' | ');
  return shown.ask.meanwhile ?? undefined;
}

function questionModelOf(shown: OpenBoardAsk, isChanging: boolean): QuestionCardModel {
  const directorAnswer = isChanging ? null : shown.ask.directorAnswer;
  return {
    cardType: 'question',
    heading: shown.ask.question,
    detail: [shown.askerName ?? BOARD_QUESTION_TOPIC, ...shown.alsoAskedByNames].join(', '),
    step: stepOf(shown, directorAnswer),
    options: shown.ask.options.map((option) => ({ label: option, note: '' })),
    answer: directorAnswer?.text ?? null,
    canChangeAnswer: directorAnswer !== null,
    isDismissed: false,
  };
}

function createAskCard(boardId: string, shown: OpenBoardAsk): HTMLElement {
  const element = el('div', 'bs-ask');
  element.dataset.askBoxId = shown.askBoxId;
  const answerForm = answerFormOf((answer) => sendAnswer(answer));
  let card = questionCardOf(questionModelOf(shown, false), { onAnswer: (label) => sendAnswer(withoutRecommendedMark(label)), onChange: () => showOptions() }, answerForm.form);

  const keepButtonOf = (directorAnswer: string) => button({ variant: 'quiet', size: 'small', textCase: 'inline', label: 'Keep', action: 'board-ask-keep', onClick: () => sendAnswer(directorAnswer) });
  const showCard = (shownCard: HTMLElement) => {
    shownCard.setAttribute('aria-label', shown.ask.question);
    const directorAnswer = shownCard.querySelector('.chat-card-answer-row') === null ? null : shown.ask.directorAnswer;
    if (directorAnswer !== null) shownCard.querySelector('.chat-card-answer-row')?.append(keepButtonOf(directorAnswer.text), answerForm.failure);
    element.replaceChildren(shownCard);
    card = shownCard;
  };
  const showOptions = () => {
    answerForm.form.append(answerForm.failure);
    showCard(questionCardOf(questionModelOf(shown, true), { onAnswer: (label) => sendAnswer(withoutRecommendedMark(label)), onChange: () => {} }, answerForm.form));
  };
  showCard(card);

  const setBusy = (isBusy: boolean) => {
    for (const actionButton of card.querySelectorAll<HTMLButtonElement>('.chat-card-option, .chat-card-answer-row button')) actionButton.disabled = isBusy;
    answerForm.answerInput.disabled = isBusy;
    answerForm.sendButton.disabled = isBusy || answerForm.answerInput.value.trim().length === 0;
  };

  const sendAnswer = (answer: string) => {
    answerForm.failure.textContent = '';
    setBusy(true);
    void boardAskAnswerAction({ boardId, askBoxId: shown.askBoxId, answer, describeFailure: answerFailureText }).then((outcome) => {
      setBusy(false);
      if (!outcome.ok) answerForm.failure.textContent = answerFailureText(outcome);
    });
  };

  element.addEventListener('pointerdown', (event) => event.stopPropagation());
  element.addEventListener('wheel', (event) => event.stopPropagation(), { passive: true });

  return element;
}

export function createAskCards(): AskCards {
  const element = el('div', 'bs-asks');
  const shownByKey = new Map<string, ShownAskCard>();

  const place = (camera: Camera) => {
    for (const { card, rect } of shownByKey.values()) {
      const left = (rect.x - CARD_RING_COVER - camera.x) * camera.scale;
      const top = (rect.y - CARD_RING_COVER - camera.y) * camera.scale;
      card.style.transform = `translate(${left}px, ${top}px) scale(${camera.scale})`;
    }
  };

  return {
    element,
    paint: (boardId, asks, camera) => {
      const shownKeys = new Set<string>();
      const newAsks: OpenBoardAsk[] = [];
      for (const shown of asks) {
        const { rect } = shown;
        if (boardId === null) continue;
        const key = `${boardId}:${shown.askBoxId}`;
        shownKeys.add(key);
        const known = shownByKey.get(key);
        const askText = JSON.stringify([shown.ask, shown.askerName, shown.alsoAskedByNames]);
        const isUnchanged = known?.askText === askText;
        const card = known && isUnchanged ? known.card : createAskCard(boardId, shown);
        if (!known) newAsks.push(shown);
        if (known && !isUnchanged) known.card.replaceWith(card);
        if (!known) element.append(card);
        shownByKey.set(key, { card, rect, askText });
        card.style.width = `${rect.width + CARD_RING_COVER * 2}px`;
        card.style.height = `${rect.height + CARD_RING_COVER * 2}px`;
      }
      for (const [key, { card }] of shownByKey) {
        if (shownKeys.has(key)) continue;
        card.remove();
        shownByKey.delete(key);
      }
      place(camera);
      return newAsks;
    },
    place,
  };
}
