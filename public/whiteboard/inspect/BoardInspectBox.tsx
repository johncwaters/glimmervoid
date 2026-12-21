import { Show, createUniqueId } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { STEP_STATUSES, WHITEBOARD_LIMITS } from '#shared/contracts/whiteboard.ts';
import type { Box, Element as BoardElement, LinkStateOfBox } from '#shared/contracts/whiteboard.ts';
import { isBackdropMedia } from '#shared/contracts/whiteboard-tiles.ts';
import { PLACED_DEVICE } from '#shared/whiteboard-devices.ts';
import type { BoardLayout } from '#shared/whiteboard-layout-core.ts';
import { isBorderlessBox } from '#shared/whiteboard-shapes.ts';
import {
  CHANGE_CHOICES,
  DEVICE_CHOICES,
  FIT_CHOICES,
  laidOutBoxPlace,
  linkableMediaOf,
  STEP_CHOICES,
} from '../board-inspect-core.ts';
import type { FieldCommit } from '../board-inspect-core.ts';
import { BoardInspectDials } from './BoardInspectDials.tsx';
import { BoardInspectInput } from './BoardInspectInput.tsx';
import { BoardInspectLinkedFile } from './BoardInspectLinkedFile.tsx';
import { BoardInspectMore } from './BoardInspectMore.tsx';
import { BoardInspectRefs } from './BoardInspectRefs.tsx';
import { BoardInspectSelect } from './BoardInspectSelect.tsx';
import { BoardInspectToggle } from './BoardInspectToggle.tsx';

interface BoardInspectBoxProps {
  box: Box;
  latest: () => BoardElement | undefined;
  layout: BoardLayout | null;
  linkState: LinkStateOfBox | null;
  reviewSection: JSX.Element;
  set: FieldCommit;
}

export function BoardInspectBox(props: BoardInspectBoxProps): JSX.Element {
  const wasInputId = `wb-inspect-was-${createUniqueId()}`;
  const latestBox = (): Box | null => {
    const element = props.latest();
    return element?.kind === 'box' ? element : null;
  };

  const commitStep = (choice: string) => {
    const status = STEP_STATUSES.find((known) => known === choice);
    if (status) {
      props.set({ step: { status } });
      return;
    }
    const stepBox = latestBox();
    if (stepBox?.place !== 'plan') {
      props.set({ step: null });
      return;
    }
    const at = laidOutBoxPlace(props.layout, props.box.id);
    props.set({ step: null, place: at ? { at } : 'aside' });
  };

  const commitChange = (change: string) => {
    if (change === 'relabeled') {
      props.set({ change, was: latestBox()?.was ?? props.box.title });
      return;
    }
    props.set({ change, was: null });
  };

  return (
    <>
      <Show when={props.box.shape === 'note'} fallback={<h3 class="wb-inspect-heading">{props.box.title}</h3>}>
        <BoardInspectInput
          field="title"
          value={props.box.title}
          maxLength={WHITEBOARD_LIMITS.title}
          ariaLabel="Title"
          onCommit={(text) => {
            const trimmed = text.trim();
            if (!trimmed) return false;
            props.set({ title: trimmed });
            return true;
          }}
        />
      </Show>
      <Show when={props.box.shape === 'device'}>
        <BoardInspectSelect
          label="Device"
          field="device"
          choices={DEVICE_CHOICES}
          value={props.box.device ?? PLACED_DEVICE}
          onCommit={(device) => props.set({ device })}
        />
      </Show>
      <BoardInspectMore>
        <BoardInspectSelect
          label="Step"
          field="step"
          choices={STEP_CHOICES}
          value={props.box.step?.status ?? 'none'}
          onCommit={commitStep}
        />
        <Show when={props.box.step}>
          <p class="wb-inspect-hint">A wire from one step to another means the second is built after the first.</p>
        </Show>
        <Show when={props.box.shape !== 'note'}>
          <BoardInspectToggle
            field="borderless"
            label="Borderless"
            checked={isBorderlessBox(props.box)}
            onCommit={(borderless) => props.set({ borderless })}
          />
        </Show>
        <BoardInspectToggle
          field="titleGradient"
          label="Gradient title"
          checked={props.box.titleGradient}
          onCommit={(titleGradient) => props.set({ titleGradient })}
        />
        <Show when={props.box.media && props.box.shape !== 'device'}>
          <BoardInspectToggle
            field="fullBleed"
            label="Full bleed"
            checked={props.box.fullBleed}
            onCommit={(fullBleed) => props.set({ fullBleed })}
          />
        </Show>
        <Show when={props.box.media?.kind === 'video'}>
          <BoardInspectToggle
            field="autoplay"
            label="Autoplay"
            checked={props.box.autoplay}
            onCommit={(autoplay) => props.set({ autoplay })}
          />
        </Show>
        <Show when={props.box.media?.kind === 'page'}>
          <BoardInspectToggle
            field="feeds"
            label="Session feed"
            checked={props.box.feeds.includes('sessions')}
            onCommit={(isFed) => props.set({ feeds: isFed ? ['sessions'] : [] })}
          />
        </Show>
        <Show when={isBackdropMedia(props.box.media)}>
          <BoardInspectToggle
            field="backdrop"
            label="Board backdrop"
            checked={props.box.backdrop}
            onCommit={(backdrop) => props.set({ backdrop })}
          />
        </Show>
        <BoardInspectSelect
          label="Change"
          field="change"
          choices={CHANGE_CHOICES}
          value={props.box.change}
          onCommit={commitChange}
        />
        <Show when={props.box.change === 'relabeled'}>
          <label class="wb-inspect-field" for={wasInputId}>
            <span class="wb-inspect-label">Was</span>
            <BoardInspectInput
              id={wasInputId}
              field="was"
              value={props.box.was ?? ''}
              maxLength={WHITEBOARD_LIMITS.title}
              onCommit={(was) => {
                const trimmed = was.trim();
                if (!trimmed) return false;
                props.set({ was: trimmed });
                return true;
              }}
            />
          </label>
        </Show>
        <BoardInspectRefs
          owner="this box"
          refs={props.box.refs}
          latestRefs={() => latestBox()?.refs ?? null}
          onCommitRefs={(refs) => props.set({ refs })}
        />
        <Show when={linkableMediaOf(props.box)}>
          {(media) => (
            <BoardInspectLinkedFile
              media={media()}
              linkState={props.linkState}
              latestMedia={() => linkableMediaOf(latestBox())}
              set={props.set}
            />
          )}
        </Show>
        <BoardInspectDials box={props.box} latestBox={latestBox} set={props.set} />
        <Show when={props.box.shape === 'device'}>
          <BoardInspectSelect
            label="Fit"
            field="fit"
            choices={FIT_CHOICES}
            value={props.box.fit}
            onCommit={(fit) => props.set({ fit })}
          />
        </Show>
        {props.reviewSection}
      </BoardInspectMore>
    </>
  );
}
