import { For, Match, Show, Switch, createMemo } from 'solid-js';
import { Dynamic } from '@solidjs/web';
import type { JSX } from '@solidjs/web';
import { PrStatusIcon } from './github/PrStatusIcon.tsx';
import { rankSignals } from './signal-core.ts';
import type { Signal } from './signal-core.ts';

interface SignalOptions {
  className?: string;
  linkUrl?: string;
  ariaLabel?: string;
  onActivate?: () => void;
}

export interface ActivatableSignal extends Signal, SignalOptions {}

interface SignalLineProps<Line extends ActivatableSignal> {
  signals: readonly Line[];
  visibleCount?: number;
  class?: string;
  nestedInInteractive?: boolean;
  useDetailText?: boolean;
  itemClassName?: string;
  dataLinksRevealed?: boolean;
  onRevealOverflow?: () => void;
}

function handleSignalClick(event: MouseEvent, onActivate: (() => void) | undefined): void {
  if (!onActivate) return;
  event.stopPropagation();
  if (event.defaultPrevented) return;
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  onActivate();
}

function handleSignalKeyDown(event: KeyboardEvent, onActivate: (() => void) | undefined): void {
  if (!onActivate) return;
  if (event.key !== 'Enter' && event.key !== ' ') return;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.stopPropagation();
  event.preventDefault();
  onActivate();
}

function SignalItem(props: {
  signal: ActivatableSignal;
  useDetailText: boolean;
  itemClassName: string;
  nestedInInteractive: boolean;
}): JSX.Element {
  const text = () => (props.useDetailText ? (props.signal.detailText ?? props.signal.text) : props.signal.text);
  const className = () => `signal ${props.signal.className ?? ''} ${props.itemClassName}`.trim();
  const content = () => (
    <>
      <Show when={props.signal.look}>
        {(look) => <PrStatusIcon icon={look().icon} tone={look().tone} />}
      </Show>
      <span class="signal-text">{text()}</span>
    </>
  );
  return (
    <Switch
      fallback={
        <Dynamic component="span" class={className()} aria-label={props.signal.ariaLabel} data-tone={props.signal.look?.tone}>
          {content()}
        </Dynamic>
      }
    >
      <Match when={props.signal.linkUrl}>
        {(linkUrl) => (
          <a
            class={className()}
            href={linkUrl()}
            target="_blank"
            rel="noopener"
            aria-label={props.signal.ariaLabel}
            data-tone={props.signal.look?.tone}
            onClick={(event) => handleSignalClick(event, props.signal.onActivate)}
            onKeyDown={(event) => handleSignalKeyDown(event, props.signal.onActivate)}
          >
            {content()}
          </a>
        )}
      </Match>
      <Match when={props.signal.onActivate}>
        <Dynamic
          component="span"
          class={className()}
          role={props.nestedInInteractive ? undefined : 'button'}
          tabindex={props.nestedInInteractive ? undefined : 0}
          aria-label={props.signal.ariaLabel}
          data-tone={props.signal.look?.tone}
          onClick={(event: MouseEvent) => handleSignalClick(event, props.signal.onActivate)}
          onKeyDown={(event: KeyboardEvent) => handleSignalKeyDown(event, props.signal.onActivate)}
        >
          {content()}
        </Dynamic>
      </Match>
    </Switch>
  );
}

function SignalOverflow(props: {
  overflowCount: number;
  nestedInInteractive: boolean;
  onRevealOverflow: (() => void) | undefined;
}): JSX.Element {
  return (
    <Show when={props.overflowCount > 0}>
      <Dynamic
        component="span"
        class="signal-overflow"
        role={props.onRevealOverflow && !props.nestedInInteractive ? 'button' : undefined}
        tabindex={props.onRevealOverflow && !props.nestedInInteractive ? 0 : undefined}
        onClick={(event: MouseEvent) => handleSignalClick(event, props.onRevealOverflow)}
        onKeyDown={(event: KeyboardEvent) => handleSignalKeyDown(event, props.onRevealOverflow)}
      >
        {`+${props.overflowCount}`}
      </Dynamic>
    </Show>
  );
}

export function SignalLine<Line extends ActivatableSignal>(props: SignalLineProps<Line>): JSX.Element {
  const ranked = createMemo(() => rankSignals(props.signals, props.visibleCount));
  const isEmpty = () => ranked().visible.length === 0 && ranked().overflowCount === 0;
  return (
    <span
      class={props.class}
      hidden={isEmpty()}
      data-links-revealed={props.dataLinksRevealed ? '' : undefined}
    >
      <For each={ranked().visible} keyed={(item) => item.key}>
        {(item) => (
          <SignalItem
            signal={item()}
            useDetailText={props.useDetailText === true}
            itemClassName={props.itemClassName ?? ''}
            nestedInInteractive={props.nestedInInteractive === true}
          />
        )}
      </For>
      <SignalOverflow
        overflowCount={ranked().overflowCount}
        nestedInInteractive={props.nestedInInteractive === true}
        onRevealOverflow={props.onRevealOverflow}
      />
    </span>
  );
}
