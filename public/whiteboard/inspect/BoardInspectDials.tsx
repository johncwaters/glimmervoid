import { For, Match, Show, Switch, createMemo } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { dialValuesOfBox } from '#shared/contracts/whiteboard.ts';
import type { Box, Dial, DialValue } from '#shared/contracts/whiteboard.ts';
import type { FieldCommit } from '../board-inspect-core.ts';
import { BoardInspectSelect } from './BoardInspectSelect.tsx';
import { BoardInspectToggle } from './BoardInspectToggle.tsx';

interface BoardInspectDialsProps {
  box: Box;
  latestBox: () => Box | null;
  set: FieldCommit;
}

export function BoardInspectDials(props: BoardInspectDialsProps): JSX.Element {
  const dials = createMemo((): readonly Dial[] => {
    const media = props.box.media;
    return media?.kind === 'page' ? media.dials : [];
  });
  const dialValues = createMemo(() => dialValuesOfBox(props.box));

  const commitDial = (dialId: string, value: DialValue) => {
    const latestParams = props.latestBox()?.params ?? {};
    props.set({ params: { ...latestParams, [dialId]: value } });
  };

  return (
    <Show when={dials().length > 0}>
      <div class="wb-inspect-list">
        <span class="wb-inspect-label">Dials</span>
        <For each={dials()} keyed={(dial) => dial.id}>
          {(dial) => {
            const field = () => `dial-${dial().id}`;
            const currentValue = () => dialValues()[dial().id] ?? dial().default;
            return (
              <Switch>
                <Match when={dial().kind === 'toggle'}>
                  <BoardInspectToggle
                    field={field()}
                    label={dial().label}
                    checked={currentValue() === true}
                    onCommit={(checked) => commitDial(dial().id, checked)}
                  />
                </Match>
                <Match when={dial().kind === 'choice' ? (dial() as Extract<Dial, { kind: 'choice' }>) : null}>
                  {(choiceDial) => (
                    <BoardInspectSelect
                      label={choiceDial().label}
                      field={field()}
                      choices={choiceDial().options.map((option) => ({ value: option, text: option }))}
                      value={String(currentValue())}
                      onCommit={(value) => commitDial(choiceDial().id, value)}
                    />
                  )}
                </Match>
                <Match when={dial().kind === 'color'}>
                  <label class="wb-inspect-field">
                    <span class="wb-inspect-label">{dial().label}</span>
                    <input
                      class="wb-inspect-dial"
                      type="color"
                      value={String(currentValue())}
                      data-field={field()}
                      onChange={(event) => commitDial(dial().id, event.currentTarget.value)}
                    />
                  </label>
                </Match>
                <Match when={dial().kind === 'range' ? (dial() as Extract<Dial, { kind: 'range' }>) : null}>
                  {(rangeDial) => (
                    <label class="wb-inspect-field">
                      <span class="wb-inspect-label">{rangeDial().label}</span>
                      <input
                        class="wb-inspect-dial"
                        type="range"
                        min={String(rangeDial().min)}
                        max={String(rangeDial().max)}
                        step={String(rangeDial().step)}
                        value={String(currentValue())}
                        data-field={field()}
                        onChange={(event) => commitDial(rangeDial().id, Number(event.currentTarget.value))}
                      />
                    </label>
                  )}
                </Match>
              </Switch>
            );
          }}
        </For>
      </div>
    </Show>
  );
}
