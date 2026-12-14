import { For, createUniqueId, onCleanup } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { OperatorActionOf } from '#shared/contracts/control-messages.ts';
import type { MobileKey, StickyModifierState } from '../mobile-keys.ts';
import { ALT_SLOT, ARROW_KEY_IDS, ARROWS_SLOT, arrowStepsForDrag, CONTROL_SLOT, isUploadKey, mobileKeyBytes, MOBILE_KEYS, MORE_SHEET_SLOTS, MORE_SLOT, STRIP_SLOTS } from '../mobile-keys.ts';
import { createLineIcon, KEYBOARD_ICON_PATH } from '../svg-dom.ts';
import { mountIsland } from '../ui/island.ts';
import { Pressable } from '../ui/Pressable.tsx';
import type { createSyncedSignal } from '../ui/store-signal.ts';

const REPEAT_START_DELAY_MS = 400;
const REPEAT_INTERVAL_MS = 60;
const KEY_BY_ID: ReadonlyMap<string, Readonly<MobileKey>> = new Map(MOBILE_KEYS.map((key) => [key.id, key]));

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

function createHoldToRepeat(press: () => void, countPress: () => void): { onPointerDown: PointerHandler; onPointerEnd: PointerHandler; onClick: (event: MouseEvent) => void; stop: () => void } {
  let repeatTimer: ReturnType<typeof setTimeout> | null = null;
  let heldPointerId: number | null = null;
  let hasRepeatedThisHold = false;

  function stop(): void {
    if (repeatTimer !== null) clearTimeout(repeatTimer);
    repeatTimer = null;
    heldPointerId = null;
  }

  function repeat(): void {
    if (!hasRepeatedThisHold) countPress();
    hasRepeatedThisHold = true;
    press();
    repeatTimer = setTimeout(repeat, REPEAT_INTERVAL_MS);
  }

  return {
    stop,
    onPointerDown: (event) => {
      event.preventDefault();
      if (event.button !== 0) return;
      stop();
      hasRepeatedThisHold = false;
      heldPointerId = event.pointerId;
      (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
      repeatTimer = setTimeout(repeat, REPEAT_START_DELAY_MS);
    },
    onPointerEnd: (event) => {
      if (event.pointerId !== heldPointerId) return;
      stop();
    },
    onClick: (event) => {
      const isKeyboardActivation = event.detail === 0;
      if (hasRepeatedThisHold && !isKeyboardActivation) return;
      countPress();
      press();
    },
  };
}

function createArrowDrag({ sendWithModifiers, countPress }: KeyStripActions): { onPointerDown: PointerHandler; onPointerMove: PointerHandler; onPointerEnd: PointerHandler } {
  let dragOrigin: { x: number; y: number } | null = null;
  let activePointerId: number | null = null;
  let hasSentArrowThisDrag = false;
  return {
    onPointerDown: (event) => {
      event.preventDefault();
      if (activePointerId !== null) return;
      (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
      activePointerId = event.pointerId;
      hasSentArrowThisDrag = false;
      dragOrigin = { x: event.clientX, y: event.clientY };
    },
    onPointerMove: (event) => {
      if (event.pointerId !== activePointerId || !dragOrigin) return;
      const arrowSteps = arrowStepsForDrag(event.clientX - dragOrigin.x, event.clientY - dragOrigin.y);
      if (!arrowSteps) return;
      if (!hasSentArrowThisDrag) countPress('arrow-pad');
      hasSentArrowThisDrag = true;
      for (let step = 0; step < arrowSteps.stepCount; step++) sendWithModifiers(mobileKeyBytes(arrowSteps.arrowKeyId));
      dragOrigin = { x: dragOrigin.x + arrowSteps.consumedX, y: dragOrigin.y + arrowSteps.consumedY };
    },
    onPointerEnd: (event) => {
      if (event.pointerId !== activePointerId) return;
      activePointerId = null;
      dragOrigin = null;
    },
  };
}

function RepeatingKey(props: { mobileKey: Readonly<MobileKey>; strip: KeyStripProps }): JSX.Element {
  const hold = createHoldToRepeat(() => { props.strip.actions.sendWithModifiers(mobileKeyBytes(props.mobileKey.id)); }, () => { props.strip.actions.countPress(props.mobileKey.id); });
  onCleanup(hold.stop);
  return (
    <Pressable
      class={props.mobileKey.isArrow ? 'phone-key phone-key-arrow' : 'phone-key'}
      text={props.mobileKey.label}
      data-key={props.mobileKey.id}
      aria-label={props.mobileKey.title}
      onPointerDown={hold.onPointerDown}
      onPointerUp={hold.onPointerEnd}
      onPointerCancel={hold.onPointerEnd}
      onClick={hold.onClick}
    />
  );
}

function PressKey(props: { mobileKey: Readonly<MobileKey>; strip: KeyStripProps; onPress: () => void }): JSX.Element {
  return (
    <Pressable
      class={props.mobileKey.isArrow ? 'phone-key phone-key-arrow' : 'phone-key'}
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
  if (props.mobileKey.repeats) return <RepeatingKey mobileKey={props.mobileKey} strip={props.strip} />;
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
  const drag = createArrowDrag(props.strip.actions);
  return (
    <Pressable
      class="phone-key phone-arrow-pad"
      text="Swipe for arrows"
      onPointerDown={drag.onPointerDown}
      onPointerMove={drag.onPointerMove}
      onPointerUp={drag.onPointerEnd}
      onPointerCancel={drag.onPointerEnd}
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
        <For each={MORE_SHEET_SLOTS}>{(slotId) => <SlotKeys slotId={slotId} strip={props} onPressKey={pressSheetKey} />}</For>
      </div>
      <div class="phone-key-strip" role="toolbar" aria-label="Terminal keys">
        <For each={STRIP_SLOTS}>{(slotId) => (slotId === MORE_SLOT ? <MoreKey strip={props} moreSheetId={moreSheetId} /> : <SlotKeys slotId={slotId} strip={props} onPressKey={pressRowKey} />)}</For>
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
