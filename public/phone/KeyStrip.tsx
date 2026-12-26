import { For, createSignal, createUniqueId, onCleanup } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { OperatorActionOf } from '#shared/contracts/control-messages.ts';
import { isEmbedded } from '../embed/embed-frame.ts';
import type { ArrowKeyId, MobileKey, StickyModifierState } from '../mobile-keys.ts';
import { ALT_SLOT, ARROW_KEY_IDS, ARROWS_SLOT, arrowSlide, CONTROL_SLOT, isClipboardKey, isUploadKey, mobileKeyBytes, MOBILE_KEYS, MORE_SHEET_SLOTS, MORE_SLOT, STRIP_SLOTS } from '../mobile-keys.ts';
import { createLineIcon, KEYBOARD_ICON_PATH, PANE_TOGGLE_ICON_PATHS } from '../svg-dom.ts';
import { mountIsland } from '../ui/island.ts';
import { Pressable } from '../ui/Pressable.tsx';
import type { createSyncedSignal } from '../ui/store-signal.ts';
import { isKeyboardChromeExpanded, onKeyboardChromeChange, toggleKeyboardChrome } from '../visible-viewport.ts';

const REPEAT_START_DELAY_MS = 400;
const HOLD_REPEAT_INTERVAL_MS = 60;
const SLIDE_REPEAT_START_DELAY_MS = 300;
const KEY_BY_ID: ReadonlyMap<string, Readonly<MobileKey>> = new Map(MOBILE_KEYS.map((key) => [key.id, key]));

const OFFERED_SHEET_SLOTS = isEmbedded() ? MORE_SHEET_SLOTS.filter((slotId) => !isClipboardKey(KEY_BY_ID.get(slotId))) : MORE_SHEET_SLOTS;

type ModifierSlot = typeof CONTROL_SLOT | typeof ALT_SLOT;
const MODIFIER_LABELS: Readonly<Record<ModifierSlot, string>> = { [CONTROL_SLOT]: 'Ctrl', [ALT_SLOT]: 'Alt' };

type KeyStripState = {
  isMoreOpen: boolean;
  isKeyboardOpen: boolean;
  modifiers: Readonly<Record<ModifierSlot, StickyModifierState>>;
  isUploading: boolean;
};

type KeyStripActions = {
  sendWithModifiers: (bytes: string | null) => void;
  pressKey: (key: Readonly<MobileKey>) => void;
  tapModifier: (slot: ModifierSlot, tappedAtMs: number) => void;
  setMoreOpen: (isOpen: boolean) => void;
  toggleKeyboard: () => void;
  uploadFile: (file: File) => void;
  countPress: (keyId: OperatorActionOf<'phone-keys'>) => void;
};

type KeyStripProps = {
  state: ReturnType<typeof createSyncedSignal<KeyStripState>>;
  actions: KeyStripActions;
};

type PointerHandler = (event: PointerEvent) => void;

function keepTerminalFocus(event: PointerEvent): void {
  event.preventDefault();
}

function isModifierSlot(slotId: string): slotId is ModifierSlot {
  return slotId === CONTROL_SLOT || slotId === ALT_SLOT;
}

type ArrowHold = { onPointerDown: PointerHandler; onPointerMove: PointerHandler; onPointerEnd: PointerHandler; onClick: (event: MouseEvent) => void; stop: () => void };

function createArrowHold({ sendWithModifiers, countPress }: KeyStripActions, pressedKeyId: OperatorActionOf<'phone-keys'> | null): ArrowHold {
  let repeatTimer: ReturnType<typeof setTimeout> | null = null;
  let heldPointerId: number | null = null;
  let pressPoint = { x: 0, y: 0 };
  let slidArrowKeyId: ArrowKeyId | null = null;
  let lastSentAtMs = 0;
  let repeatIntervalMs = HOLD_REPEAT_INTERVAL_MS;
  let hasSentThisHold = false;

  function stopRepeating(): void {
    if (repeatTimer !== null) clearTimeout(repeatTimer);
    repeatTimer = null;
  }

  function stop(): void {
    stopRepeating();
    heldPointerId = null;
    slidArrowKeyId = null;
  }

  function sendHeldArrow(arrowKeyId: string, countedAs: OperatorActionOf<'phone-keys'>): void {
    if (!hasSentThisHold) countPress(countedAs);
    hasSentThisHold = true;
    lastSentAtMs = performance.now();
    sendWithModifiers(mobileKeyBytes(arrowKeyId));
  }

  function repeatAfter(delayMs: number, arrowKeyId: string, countedAs: OperatorActionOf<'phone-keys'>): void {
    stopRepeating();
    repeatTimer = setTimeout(() => {
      sendHeldArrow(arrowKeyId, countedAs);
      repeatAfter(repeatIntervalMs, arrowKeyId, countedAs);
    }, delayMs);
  }

  return {
    stop,
    onPointerDown: (event) => {
      event.preventDefault();
      if (event.button !== 0 || heldPointerId !== null) return;
      hasSentThisHold = false;
      repeatIntervalMs = HOLD_REPEAT_INTERVAL_MS;
      heldPointerId = event.pointerId;
      pressPoint = { x: event.clientX, y: event.clientY };
      (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
      if (pressedKeyId) repeatAfter(REPEAT_START_DELAY_MS, pressedKeyId, pressedKeyId);
    },
    onPointerMove: (event) => {
      if (event.pointerId !== heldPointerId) return;
      const slide = arrowSlide(event.clientX - pressPoint.x, event.clientY - pressPoint.y, slidArrowKeyId);
      if (!slide) {
        if (slidArrowKeyId) stopRepeating();
        slidArrowKeyId = null;
        return;
      }
      const isFaster = slide.repeatIntervalMs < repeatIntervalMs;
      repeatIntervalMs = slide.repeatIntervalMs;
      if (slide.arrowKeyId === slidArrowKeyId) {
        if (isFaster) repeatAfter(Math.max(0, lastSentAtMs + repeatIntervalMs - performance.now()), slide.arrowKeyId, 'arrow-pad');
        return;
      }
      slidArrowKeyId = slide.arrowKeyId;
      sendHeldArrow(slide.arrowKeyId, 'arrow-pad');
      repeatAfter(SLIDE_REPEAT_START_DELAY_MS, slide.arrowKeyId, 'arrow-pad');
    },
    onPointerEnd: (event) => {
      if (event.pointerId !== heldPointerId) return;
      stop();
    },
    onClick: (event) => {
      const isKeyboardActivation = event.detail === 0;
      if (!pressedKeyId || (hasSentThisHold && !isKeyboardActivation)) return;
      countPress(pressedKeyId);
      sendWithModifiers(mobileKeyBytes(pressedKeyId));
    },
  };
}

function ArrowKey(props: { mobileKey: Readonly<MobileKey>; strip: KeyStripProps }): JSX.Element {
  const hold = createArrowHold(props.strip.actions, props.mobileKey.id);
  onCleanup(hold.stop);
  return (
    <Pressable
      class="phone-key phone-key-arrow"
      text={props.mobileKey.label}
      data-key={props.mobileKey.id}
      aria-label={props.mobileKey.title}
      onPointerDown={hold.onPointerDown}
      onPointerMove={hold.onPointerMove}
      onPointerUp={hold.onPointerEnd}
      onPointerCancel={hold.onPointerEnd}
      onClick={hold.onClick}
    />
  );
}

function PressKey(props: { mobileKey: Readonly<MobileKey>; strip: KeyStripProps; onPress: () => void }): JSX.Element {
  return (
    <Pressable
      class="phone-key"
      text={props.mobileKey.label}
      data-key={props.mobileKey.id}
      aria-label={props.mobileKey.title}
      disabled={isUploadKey(props.mobileKey) && props.strip.state.read().isUploading}
      onPointerDown={keepTerminalFocus}
      onClick={() => {
        props.strip.actions.countPress(props.mobileKey.id);
        props.onPress();
      }}
    >
      {props.mobileKey.iconPath && createLineIcon(props.mobileKey.iconPath, '1.5')}
    </Pressable>
  );
}

function MobileKeyButton(props: { mobileKey: Readonly<MobileKey>; strip: KeyStripProps; onPress: () => void }): JSX.Element {
  if (props.mobileKey.isArrow) return <ArrowKey mobileKey={props.mobileKey} strip={props.strip} />;
  return <PressKey mobileKey={props.mobileKey} strip={props.strip} onPress={props.onPress} />;
}

function ModifierKey(props: { slot: ModifierSlot; strip: KeyStripProps }): JSX.Element {
  const modifierState = () => props.strip.state.read().modifiers[props.slot];
  return (
    <Pressable
      class="phone-key phone-key-modifier"
      text={MODIFIER_LABELS[props.slot]}
      data-key={props.slot}
      aria-pressed={modifierState() === 'off' ? 'false' : 'true'}
      data-locked={modifierState() === 'locked' ? '' : undefined}
      onPointerDown={keepTerminalFocus}
      onClick={(event) => {
        props.strip.actions.countPress(props.slot);
        props.strip.actions.tapModifier(props.slot, event.timeStamp);
      }}
    />
  );
}

function ArrowPad(props: { strip: KeyStripProps }): JSX.Element {
  const hold = createArrowHold(props.strip.actions, null);
  onCleanup(hold.stop);
  return (
    <Pressable
      class="phone-key phone-arrow-pad"
      text="Swipe for arrows"
      onPointerDown={hold.onPointerDown}
      onPointerMove={hold.onPointerMove}
      onPointerUp={hold.onPointerEnd}
      onPointerCancel={hold.onPointerEnd}
    />
  );
}

function SlotKeys(props: { slotId: string; strip: KeyStripProps; onPressKey: (key: Readonly<MobileKey>) => void }): JSX.Element {
  if (isModifierSlot(props.slotId)) return <ModifierKey slot={props.slotId} strip={props.strip} />;
  if (props.slotId === ARROWS_SLOT) {
    return (
      <>
        <ArrowPad strip={props.strip} />
        <For each={ARROW_KEY_IDS}>{(arrowKeyId) => <SlotKeys slotId={arrowKeyId} strip={props.strip} onPressKey={props.onPressKey} />}</For>
      </>
    );
  }
  const mobileKey = KEY_BY_ID.get(props.slotId);
  if (!mobileKey) return null;
  return <MobileKeyButton mobileKey={mobileKey} strip={props.strip} onPress={() => { props.onPressKey(mobileKey); }} />;
}

function MoreKey(props: { strip: KeyStripProps; moreSheetId: string }): JSX.Element {
  const stripState = () => props.strip.state.read();
  const isModifierHeldOutOfSight = () => !stripState().isMoreOpen && Object.values(stripState().modifiers).some((modifier) => modifier !== 'off');
  return (
    <Pressable
      class="phone-key phone-key-more"
      text="More"
      data-key={MORE_SLOT}
      aria-label="More keys"
      aria-expanded={stripState().isMoreOpen ? 'true' : 'false'}
      aria-controls={props.moreSheetId}
      data-modifier-held={isModifierHeldOutOfSight() ? '' : undefined}
      onPointerDown={keepTerminalFocus}
      onClick={() => {
        props.strip.actions.countPress(MORE_SLOT);
        props.strip.actions.setMoreOpen(!props.strip.state.peek().isMoreOpen);
      }}
    />
  );
}

function ChromeKey(props: { countPress: KeyStripActions['countPress'] }): JSX.Element {
  const [isChromeExpanded, setIsChromeExpanded] = createSignal(isKeyboardChromeExpanded());
  onCleanup(onKeyboardChromeChange(setIsChromeExpanded));
  return (
    <Pressable
      class="phone-key phone-key-chrome"
      data-key="chrome"
      aria-label="Toggle chrome"
      aria-pressed={isChromeExpanded() ? 'true' : 'false'}
      onPointerDown={keepTerminalFocus}
      onClick={() => {
        props.countPress('chrome');
        toggleKeyboardChrome();
      }}
    >
      {createLineIcon(isChromeExpanded() ? PANE_TOGGLE_ICON_PATHS.left.collapse : PANE_TOGGLE_ICON_PATHS.left.expand, '1.5')}
    </Pressable>
  );
}

function KeyStrip(props: KeyStripProps): JSX.Element {
  const moreSheetId = `phone-key-more-sheet-${createUniqueId()}`;
  let filePicker: HTMLInputElement | undefined;
  const stripState = () => props.state.read();

  function pressRowKey(key: Readonly<MobileKey>): void {
    if (isUploadKey(key)) {
      filePicker?.click();
      return;
    }
    props.actions.pressKey(key);
  }

  function pressSheetKey(key: Readonly<MobileKey>): void {
    pressRowKey(key);
    props.actions.setMoreOpen(false);
  }

  function takePickedFile(event: Event): void {
    const picker = event.currentTarget as HTMLInputElement;
    const file = picker.files?.[0] ?? null;
    picker.value = '';
    if (file) props.actions.uploadFile(file);
  }

  return (
    <>
      <div class="phone-key-more-sheet" id={moreSheetId} role="toolbar" aria-label="More terminal keys" hidden={!stripState().isMoreOpen}>
        <For each={OFFERED_SHEET_SLOTS}>{(slotId) => <SlotKeys slotId={slotId} strip={props} onPressKey={pressSheetKey} />}</For>
      </div>
      <div class="phone-key-strip" role="toolbar" aria-label="Terminal keys">
        <For each={STRIP_SLOTS}>{(slotId) => (slotId === MORE_SLOT ? <MoreKey strip={props} moreSheetId={moreSheetId} /> : <SlotKeys slotId={slotId} strip={props} onPressKey={pressRowKey} />)}</For>
        <ChromeKey countPress={props.actions.countPress} />
        <Pressable
          class="phone-key phone-key-keyboard"
          data-key="keyboard"
          aria-label="Keyboard"
          aria-pressed={stripState().isKeyboardOpen ? 'true' : 'false'}
          onPointerDown={keepTerminalFocus}
          onClick={() => {
            props.actions.countPress('keyboard');
            props.actions.toggleKeyboard();
          }}
        >
          {createLineIcon(KEYBOARD_ICON_PATH, '1.5')}
        </Pressable>
      </div>
      <input ref={(element) => { filePicker = element; }} class="phone-file-picker" type="file" hidden onChange={takePickedFile} />
    </>
  );
}

export function mountKeyStrip(props: KeyStripProps): HTMLElement {
  const host = (<div class="phone-key-block" />) as HTMLDivElement;
  mountIsland(host, () => <KeyStrip {...props} />, { lifecycleHost: document.documentElement });
  return host;
}

export type { KeyStripState, ModifierSlot };
