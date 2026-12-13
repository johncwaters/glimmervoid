import { For, Show, createSignal } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { createLineIcon } from '../svg-dom.ts';
import { isSoundEnabled } from '../ui-prefs.ts';
import { loadKeySounds, playKeyDown, playKeyLock, unlockKeySound } from './cassette-sound.ts';
import { Pressable } from '../ui/Pressable.tsx';

export interface CassetteKey {
  readonly id: string;
  readonly label: string;
  readonly iconPath: string;
  readonly iconUrl: string | null;
  readonly attention: { readonly isActive: boolean; readonly level: string | null };
}

interface CassetteKeysProps {
  label: string;
  idPrefix: string;
  keys: readonly CassetteKey[];
  latchedId: string | null;
  onPress: (id: string) => void;
}

const MIN_HELD_MS = 80;
const LOCK_BUZZ_MS = 18;

export function CassetteKeys(props: CassetteKeysProps): JSX.Element {
  const [heldId, setHeldId] = createSignal<string | null>(null);
  const [lockingId, setLockingId] = createSignal<string | null>(null);
  let keyDownId: string | null = null;
  let heldSinceMs = 0;
  let releaseTimer = 0;
  if (isSoundEnabled()) loadKeySounds();

  const pushDown = (id: string) => {
    window.clearTimeout(releaseTimer);
    keyDownId = id;
    heldSinceMs = performance.now();
    setLockingId(null);
    setHeldId(id);
    if (isSoundEnabled()) playKeyDown();
    props.onPress(id);
  };
  const lock = (id: string) => {
    setLockingId(id);
    if (isSoundEnabled()) playKeyLock();
    navigator.vibrate?.(LOCK_BUZZ_MS);
  };
  const letGo = (id: string) => {
    if (keyDownId !== id) return;
    window.clearTimeout(releaseTimer);
    releaseTimer = window.setTimeout(() => {
      keyDownId = null;
      setHeldId(null);
      if (props.latchedId === id) lock(id);
    }, Math.max(0, MIN_HELD_MS - (performance.now() - heldSinceMs)));
  };
  const pushDownWithPointer = (event: PointerEvent, id: string) => {
    if (event.button !== 0) return;
    (event.currentTarget as Element).setPointerCapture(event.pointerId);
    pushDown(id);
  };
  const letGoWithPointer = (id: string) => {
    if (isSoundEnabled()) unlockKeySound();
    letGo(id);
  };
  const pressWithKeyboard = (event: MouseEvent, id: string) => {
    if (event.detail !== 0) return;
    pushDown(id);
    letGo(id);
  };

  return (
    <nav class="cassette-deck" aria-label={props.label}>
      <For each={props.keys} keyed={(key) => key.id}>
        {(key) => (
          <Pressable
            id={`${props.idPrefix}-${key().id}`}
            class="cassette-key"
            data-latched={key().id === props.latchedId ? '' : undefined}
            aria-current={key().id === props.latchedId ? 'page' : undefined}
            data-held={key().id === heldId() ? '' : undefined}
            data-locking={key().id === lockingId() ? '' : undefined}
            onPointerDown={(event) => pushDownWithPointer(event, key().id)}
            onPointerUp={() => letGoWithPointer(key().id)}
            onPointerCancel={() => letGo(key().id)}
            onMouseDown={(event) => event.preventDefault()}
            onContextMenu={(event) => event.preventDefault()}
            onClick={(event) => pressWithKeyboard(event, key().id)}
          >
            <span class="cassette-key-body">
              <span class="cassette-key-cap">
                {key().iconUrl === null ? createLineIcon(key().iconPath) : <img class="pack-tab-icon" src={key().iconUrl ?? ''} alt="" decoding="async" referrerpolicy="no-referrer" />}
                <span class="cassette-key-label">{key().label}</span>
                <Show when={key().attention.isActive}><span class="cassette-key-lamp" data-attention={key().attention.level ?? undefined} aria-hidden="true" /></Show>
                <span class="cassette-key-clamp" aria-hidden="true" />
              </span>
            </span>
          </Pressable>
        )}
      </For>
    </nav>
  );
}
