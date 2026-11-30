import { For, createSignal } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { Button } from '../ui/Button.tsx';
import { Pressable } from '../ui/Pressable.tsx';
import { mountCardLine } from './CardLine.tsx';
import type { CardLine } from './CardLine.tsx';
import { toggledHistory } from './card-problems-core.ts';
import type { ManagerHistoryRow, ManagerLineModel } from './card-problems-core.ts';

interface ManagerLineHandlers {
  readHistory: () => ManagerHistoryRow[];
  onDismiss: () => void;
}

function ManagerDecisionLine(props: { model: ManagerLineModel } & ManagerLineHandlers): JSX.Element {
  const [isExpanded, setIsExpanded] = createSignal(false);
  const [history, setHistory] = createSignal<ManagerHistoryRow[] | null>(null);
  return (
    <>
      <Pressable class="session-manager-line-text" aria-expanded={isExpanded() ? 'true' : 'false'} onClick={() => setIsExpanded((isOpen) => !isOpen)}>
        <span>{props.model.text}</span>
      </Pressable>
      <span class="session-manager-line-earlier">{props.model.earlierText}</span>
      <Pressable
        class="ui-button session-manager-line-history"
        data-variant="quiet"
        data-size="small"
        aria-expanded={history() === null ? 'false' : 'true'}
        onClick={() => setHistory((shown) => toggledHistory(shown, props.readHistory))}
      >
        History
      </Pressable>
      <Button variant="quiet" size="small" label="Dismiss" onClick={() => props.onDismiss()} />
      <ol class="session-manager-history" hidden={history() === null}>
        <For each={history() ?? []}>
          {(row) => <li><time class="session-manager-history-time" datetime={row.isoTime}>{row.timeText}</time>{row.text}</li>}
        </For>
      </ol>
    </>
  );
}

export function mountManagerDecisionLine(nextSibling: HTMLElement, model: ManagerLineModel, handlers: ManagerLineHandlers): CardLine<ManagerLineModel> {
  return mountCardLine('session-manager-line', nextSibling, model, (read) => <ManagerDecisionLine model={read()} {...handlers} />);
}
