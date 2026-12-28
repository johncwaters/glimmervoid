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
        <svg class="nox-nest-svg" viewBox="0 0 64 26" fill="none" aria-hidden="true">
          <ellipse class="nox-nest-hollow" cx="32" cy="15" rx="25" ry="6.5" />
          <path class="nox-nest-rim" d="M8 14C14 23 50 23 56 14" />
          <path class="nox-nest-weave" d="M12 12C22 19 42 19 52 12M16 17C26 22 38 22 48 17" />
          <path class="nox-nest-twigs" d="M6 16L17 12M58 16L47 12M20 21L34 16M44 21L30 16" />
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
