import { Show, createEffect } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { StatusIcon } from '#shared/state-icons.ts';
import { paintStatusIcon } from '../status-icon.ts';

export type ActionStatusTone = 'busy' | 'ok' | 'error';

export interface ActionStatus {
  element: HTMLElement;
  show: (tone: ActionStatusTone, text: string) => void;
  clear: () => void;
}

interface ActionStatusLineProps {
  tone: ActionStatusTone | null;
  text: string;
  class: string;
  id?: string;
  role?: 'status' | 'alert';
}

const ICON_BY_TONE: Readonly<Record<ActionStatusTone, StatusIcon>> = {
  busy: 'working',
  ok: 'complete',
  error: 'failed',
};

function actionStatusParts(element: HTMLElement): { iconElement: HTMLElement; textElement: HTMLElement } {
  const existingIcon = element.querySelector<HTMLElement>(':scope > .action-status-icon');
  const existingText = element.querySelector<HTMLElement>(':scope > .action-status-text');
  if (existingIcon && existingText && element.childNodes.length === 2) {
    return { iconElement: existingIcon, textElement: existingText };
  }
  const iconElement = (<span class="action-status-icon" aria-hidden="true" />) as HTMLSpanElement;
  const textElement = (<span class="action-status-text" />) as HTMLSpanElement;
  element.replaceChildren(iconElement, textElement);
  return { iconElement, textElement };
}

function clearActionStatusElement(element: HTMLElement): void {
  element.replaceChildren();
  delete element.dataset.tone;
}

function withActionStatusClass(className: string): string {
  const trimmed = className.trim();
  if (trimmed === '') return 'action-status';
  return trimmed.split(/\s+/).includes('action-status') ? trimmed : `action-status ${trimmed}`;
}

export function ActionStatusLine(props: ActionStatusLineProps): JSX.Element {
  return (
    <p
      class={withActionStatusClass(props.class)}
      id={props.id}
      role={props.role ?? 'status'}
      data-tone={props.text && props.tone ? props.tone : undefined}
      hidden={props.text === ''}
    >
      <Show when={props.text}>
        <Show when={props.tone} fallback={props.text}>
          {(tone) => {
            let iconElement!: HTMLSpanElement;
            createEffect(
              () => tone(),
              (currentTone) => { paintStatusIcon(iconElement, ICON_BY_TONE[currentTone]); },
            );
            return (
              <>
                <span ref={(element) => { iconElement = element; }} class="action-status-icon" aria-hidden="true" />
                <span class="action-status-text">{props.text}</span>
              </>
            );
          }}
        </Show>
      </Show>
    </p>
  );
}

export function ErrorLine(props: { text: string; id?: string }): JSX.Element {
  return <ActionStatusLine class="ui-error-line" role="alert" tone="error" text={props.text} id={props.id} />;
}

export function paintActionStatusElement(element: HTMLElement, tone: ActionStatusTone | null, text: string): void {
  if (!text) {
    clearActionStatusElement(element);
    return;
  }
  if (!tone) {
    clearActionStatusElement(element);
    element.textContent = text;
    return;
  }
  element.dataset.tone = tone;
  const { iconElement, textElement } = actionStatusParts(element);
  paintStatusIcon(iconElement, ICON_BY_TONE[tone]);
  textElement.textContent = text;
}

export function createActionStatusElement(className = 'action-status'): ActionStatus {
  const element = (<p role="status" hidden />) as HTMLParagraphElement;
  element.className = withActionStatusClass(className);
  const clear = (): void => {
    element.hidden = true;
    clearActionStatusElement(element);
  };
  const show = (tone: ActionStatusTone, text: string): void => {
    paintActionStatusElement(element, tone, text);
    element.hidden = !text;
  };
  return { element, show, clear };
}
