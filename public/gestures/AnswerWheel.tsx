import { For, Show, untrack } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { HAND_ICON_PATH } from '../svg-dom.ts';
import { mountIsland } from '../ui/island.ts';
import type { AnswerWheelView } from './answer-wheel-core.ts';

function AnswerWheel(props: { view: AnswerWheelView | null }): JSX.Element {
  return (
    <Show when={props.view}>
      {(view) => (
        <div class="answer-wheel" role="status">
          <div class="answer-wheel-question">{view().question}</div>
          <div class="answer-wheel-choices">
            <svg viewBox="-104 -104 208 208" aria-hidden="true">
              <For each={view().choices} keyed={false}>
                {(choice) => <path class="answer-wheel-wedge" d={choice().path} data-look={choice().look} transform={choice().look === 'plain' ? undefined : `translate(${choice().shift.x} ${choice().shift.y})`} />}
              </For>
              <circle class="answer-wheel-hub" r="48" />
              <line class="answer-wheel-spoke" x1="0" y1="0" x2={view().hand.x} y2={view().hand.y} />
              <g class="answer-wheel-hand" data-holding={view().isHolding ? '' : undefined} transform={`translate(${view().hand.x - 14} ${view().hand.y - 14}) scale(1.75)`}>
                <path d={HAND_ICON_PATH} />
              </g>
            </svg>
            <Show when={view().choices.length} keyed>
              <For each={view().choices} keyed={false}>
                {(choice) => (
                  <div ref={(element) => element.style.setProperty('--label-offset', `${untrack(() => choice().labelOffset)}px`)} class="answer-wheel-label" data-side={choice().side} data-grows={choice().labelGrows} data-look={choice().look}>
                    <span>{choice().label}</span>
                  </div>
                )}
              </For>
            </Show>
          </div>
          <div class="answer-wheel-foot">{view().foot}</div>
        </div>
      )}
    </Show>
  );
}

export function mountAnswerWheel(readView: () => AnswerWheelView | null): void {
  const host = document.createElement('div');
  host.className = 'answer-wheel-host';
  document.body.append(host);
  mountIsland(host, () => <AnswerWheel view={readView()} />);
}
