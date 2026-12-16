import { For, Match, Show, Switch, createMemo, getOwner } from 'solid-js';
import { Dynamic } from '@solidjs/web';
import type { JSX } from '@solidjs/web';
import { createPrStatusIcon } from './github/pr-status-icon.ts';
import { rankSignals, signalsSignature } from './signal-core.ts';
import type { Signal } from './signal-core.ts';
import { mountIsland } from './ui/island.ts';
import { createSyncedSignal } from './ui/store-signal.ts';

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

interface SignalLineOptions {
  visibleCount?: number;
  variant?: string;
  onRevealOverflow?: () => void;
}

interface MountedSlotState {
  signals: readonly ActivatableSignal[];
  visibleCount: number | undefined;
  buildSignal: ((signal: ActivatableSignal) => HTMLElement) | undefined;
  onRevealOverflow: (() => void) | undefined;
  nestedInInteractive: boolean;
}

const slotStateByElement = new WeakMap<HTMLElement, ReturnType<typeof createSyncedSignal<MountedSlotState>>>();
const pendingStateByElement = new WeakMap<HTMLElement, MountedSlotState>();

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
  const lookKey = createMemo(() => (props.signal.look ? `${props.signal.look.icon}|${props.signal.look.tone}` : null));
  const icon = createMemo(() => {
    if (lookKey() === null) return null;
    const look = props.signal.look;
    return look ? createPrStatusIcon(look.icon, look.tone) : null;
  });
  const content = () => (
    <>
      {icon()}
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

function removeKeyboardStop(signalElement: HTMLElement): void {
  signalElement.removeAttribute('tabindex');
  signalElement.removeAttribute('role');
}

function stripNestedKeyboardStops(element: HTMLElement, nestedInInteractive: boolean): HTMLElement {
  if (!nestedInInteractive) return element;
  removeKeyboardStop(element);
  for (const descendant of element.querySelectorAll<HTMLElement>('[role="button"]')) removeKeyboardStop(descendant);
  return element;
}

function MountedSignalSlot(props: { state: MountedSlotState }): JSX.Element {
  const ranked = createMemo(() => rankSignals(props.state.signals, props.state.visibleCount));
  return (
    <>
      <For each={ranked().visible} keyed={(item) => item.key}>
        {(item) => (
          <Show
            when={props.state.buildSignal}
            fallback={
              <SignalItem
                signal={item()}
                useDetailText={false}
                itemClassName=""
                nestedInInteractive={props.state.nestedInInteractive}
              />
            }
          >
            {(buildSignal) => <>{stripNestedKeyboardStops(buildSignal()(item()), props.state.nestedInInteractive)}</>}
          </Show>
        )}
      </For>
      <SignalOverflow
        overflowCount={ranked().overflowCount}
        nestedInInteractive={props.state.nestedInInteractive}
        onRevealOverflow={props.state.onRevealOverflow}
      />
    </>
  );
}

function createOwnedSignalElement(signal: ActivatableSignal): HTMLElement {
  const className = `signal ${signal.className ?? ''}`.trim();
  const icon = signal.look ? createPrStatusIcon(signal.look.icon, signal.look.tone) : null;
  if (signal.linkUrl) {
    return (
      <a
        class={className}
        href={signal.linkUrl}
        target="_blank"
        rel="noopener"
        aria-label={signal.ariaLabel}
        data-tone={signal.look?.tone}
        onClick={(event) => handleSignalClick(event, signal.onActivate)}
        onKeyDown={(event) => handleSignalKeyDown(event, signal.onActivate)}
      >
        {icon}
        <span class="signal-text">{signal.text}</span>
      </a>
    ) as HTMLElement;
  }
  if (signal.onActivate) {
    const rendered = (
      <Dynamic
        component="span"
        class={className}
        role="button"
        tabindex={0}
        aria-label={signal.ariaLabel}
        data-tone={signal.look?.tone}
        onClick={(event: MouseEvent) => handleSignalClick(event, signal.onActivate)}
        onKeyDown={(event: KeyboardEvent) => handleSignalKeyDown(event, signal.onActivate)}
      >
        {icon}
        <span class="signal-text">{signal.text}</span>
      </Dynamic>
    ) as unknown;
    return (typeof rendered === 'function' ? rendered() : rendered) as HTMLElement;
  }
  const element = (
    <span class={className} data-tone={signal.look?.tone}>
      {icon}
      <span class="signal-text">{signal.text}</span>
    </span>
  ) as HTMLSpanElement;
  if (signal.ariaLabel) element.setAttribute('aria-label', signal.ariaLabel);
  return element;
}

export function createSignal(
  signal: Signal,
  { className = '', linkUrl, ariaLabel, onActivate }: SignalOptions = {},
): HTMLElement {
  const fullSignal: ActivatableSignal = { ...signal, className, linkUrl, ariaLabel, onActivate };
  if (getOwner() !== null) return createOwnedSignalElement(fullSignal);
  const host = (<span />) as HTMLSpanElement;
  mountIsland(
    host,
    () => <SignalItem signal={fullSignal} useDetailText={false} itemClassName="" nestedInInteractive={false} />,
    { lifecycleHost: document.body },
  );
  return (host.firstElementChild as HTMLElement | null) ?? host;
}

export function paintSignalLine<Line extends ActivatableSignal>(
  slot: HTMLElement,
  signals: readonly Line[],
  buildSignal?: (signal: Line) => HTMLElement,
  { visibleCount, variant = '', onRevealOverflow }: SignalLineOptions = {},
): void {
  const signature = `${variant}\n${signalsSignature(signals)}`;
  if (slot.dataset.signalSignature === signature) return;
  slot.dataset.signalSignature = signature;
  const nextState: MountedSlotState = {
    signals,
    visibleCount,
    buildSignal: buildSignal as ((signal: ActivatableSignal) => HTMLElement) | undefined,
    onRevealOverflow,
    nestedInInteractive: Boolean(slot.closest('button, a[href]')),
  };
  slot.hidden = signals.length === 0;
  const existing = slotStateByElement.get(slot);
  if (existing) {
    existing.update(nextState);
    return;
  }
  const hasPendingMount = pendingStateByElement.has(slot);
  pendingStateByElement.set(slot, nextState);
  if (hasPendingMount) return;
  queueMicrotask(() => {
    const latestState = pendingStateByElement.get(slot);
    pendingStateByElement.delete(slot);
    if (!latestState) return;
    if (!slot.isConnected) {
      delete slot.dataset.signalSignature;
      return;
    }
    const slotState = createSyncedSignal(latestState);
    slotStateByElement.set(slot, slotState);
    slot.replaceChildren();
    mountIsland(slot, () => <MountedSignalSlot state={slotState.read()} />);
  });
}
