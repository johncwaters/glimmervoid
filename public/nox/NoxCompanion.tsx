import './nox.css';
import { Portal } from '@solidjs/web';
import type { JSX } from '@solidjs/web';
import { Pressable } from '../ui/Pressable.tsx';
import { mountIsland } from '../ui/island.ts';
import type { NoxBubbleTone } from './nox-brain-core.ts';

interface NoxCompanionProps {
  bubbleText: string;
  isBubbleVisible: boolean;
  bubbleTone: NoxBubbleTone;
  isSleeping: boolean;
  onNestClick: () => void;
  onNestRef: (element: HTMLButtonElement) => void;
  onStageRef: (element: HTMLDivElement) => void;
  onBubbleRef: (element: HTMLDivElement) => void;
}

interface MountNoxIslandOptions {
  host: HTMLElement;
  readBubbleText: () => string;
  readBubbleVisible: () => boolean;
  readBubbleTone: () => NoxBubbleTone;
  readSleeping: () => boolean;
  onNestClick: () => void;
  onNestRef: (element: HTMLButtonElement) => void;
  onStageRef: (element: HTMLDivElement) => void;
  onBubbleRef: (element: HTMLDivElement) => void;
}

function NoxCompanion(props: NoxCompanionProps): JSX.Element {
  return (
    <>
      <Pressable
        class="nox-nest"
        data-state={props.isSleeping ? 'sleeping' : 'awake'}
        aria-label="Call Nox to nest"
        ref={props.onNestRef}
        onClick={() => props.onNestClick()}
      >
        <svg class="nox-nest-back-svg" viewBox="0 0 88 42" fill="none" aria-hidden="true">
          <ellipse class="nox-nest-shadow" cx="44" cy="38" rx="33" ry="3.5" />
          <path class="nox-nest-outer-twigs" d="M13 18L3 14M75 18L85 14M18 14L9 9M70 14L79 9M10 24L4 27M78 24L84 27" />
          <path class="nox-nest-bowl-back" d="M10 20C14 11 74 11 78 20C76 34 62 38 44 38C26 38 12 34 10 20Z" />
          <ellipse class="nox-nest-hollow" cx="44" cy="20" rx="29" ry="7.5" />
          <ellipse class="nox-nest-lining" cx="44" cy="21" rx="22" ry="4.5" />
          <path class="nox-nest-back-rim" d="M15 18C26 12 62 12 73 18" />
          <path class="nox-nest-back-accent" d="M23 16C34 13 54 13 65 16" />
        </svg>
        <svg class="nox-nest-front-svg" viewBox="0 0 88 42" fill="none" aria-hidden="true">
          <path class="nox-nest-bowl-front" d="M10 20C14 34 28 38 44 38C60 38 74 34 78 20C68 26 56 28 44 28C32 28 20 26 10 20Z" />
          <path class="nox-nest-braid-deep" d="M13 24C26 32 62 32 75 24M19 31C33 37 55 37 69 31" />
          <path class="nox-nest-braid-mid" d="M11 21C23 29 65 29 77 21M16 27C30 34 58 34 72 27" />
          <path class="nox-nest-braid-hi" d="M17 23L31 29M71 23L57 29M33 28L52 34M55 28L36 34M22 33L39 36M66 33L49 36" />
          <path class="nox-nest-front-twigs" d="M8 23L18 22M80 23L70 22M14 30L8 32M74 30L80 32" />
          <path class="nox-nest-feather" d="M58 29C62 27 66 26 69 27" />
        </svg>
      </Pressable>
      <Portal mount={document.body}>
        <div class="nox-stage" aria-hidden="true" ref={props.onStageRef} />
        <div
          class="nox-bubble"
          role="status"
          aria-live="polite"
          data-visible={props.isBubbleVisible ? 'true' : 'false'}
          data-tone={props.bubbleTone}
          ref={props.onBubbleRef}
        >
          {props.bubbleText}
        </div>
      </Portal>
    </>
  );
}

export function mountNoxCompanionIsland(options: MountNoxIslandOptions): () => void {
  return mountIsland(
    options.host,
    () => (
      <NoxCompanion
        bubbleText={options.readBubbleText()}
        isBubbleVisible={options.readBubbleVisible()}
        bubbleTone={options.readBubbleTone()}
        isSleeping={options.readSleeping()}
        onNestClick={options.onNestClick}
        onNestRef={options.onNestRef}
        onStageRef={options.onStageRef}
        onBubbleRef={options.onBubbleRef}
      />
    ),
    { lifecycleHost: options.host },
  );
}
