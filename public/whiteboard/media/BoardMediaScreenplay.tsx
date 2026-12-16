import { For, Show, createMemo } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { emphasisSegmentsOf, screenplayLinesOf, screenplayPagesOf } from '../../doc-editor/fountain-style-core.ts';
import { placeheldPartsOf } from '../pen-mark-core.ts';
import type { PlaceheldMark } from '../pen-mark-core.ts';
import { penMarkHostOf } from '../PenMark.tsx';

interface BoardMediaScreenplayProps {
  placeheldSource: string;
  marks: readonly PlaceheldMark[];
}

function renderMarkedText(text: string, marks: readonly PlaceheldMark[]): (string | HTMLElement)[] {
  return placeheldPartsOf(text, marks).map((part) => (part.kind === 'text' ? part.text : penMarkHostOf(part.mark.view)));
}

export function BoardMediaScreenplay(props: BoardMediaScreenplayProps): JSX.Element {
  const pages = createMemo(() => screenplayPagesOf(screenplayLinesOf(props.placeheldSource)));

  return (
    <div class="wb-screenplay">
      <For each={pages()} keyed={false}>
        {(page) => (
          <div class="wb-screenplay-page" data-page={String(page().number)}>
            <Show when={page().number >= 2}>
              <div class="wb-screenplay-page-number">{page().number}.</div>
            </Show>
            <For each={page().rows} keyed={false}>
              {(row) => (
                <div
                  class="wb-screenplay-line"
                  data-element={row().element}
                  data-scene-number={row().sceneNumber || undefined}
                >
                  <For each={emphasisSegmentsOf(row().text)} keyed={false}>
                    {(segment) => {
                      const isPlain = () => !segment().isBold && !segment().isItalic && !segment().isUnderlined;
                      return (
                        <Show
                          when={isPlain()}
                          fallback={(
                            <span
                              class="wb-screenplay-emphasis"
                              data-bold={String(segment().isBold)}
                              data-italic={String(segment().isItalic)}
                              data-underlined={String(segment().isUnderlined)}
                            >
                              {renderMarkedText(segment().text, props.marks)}
                            </span>
                          )}
                        >
                          {renderMarkedText(segment().text, props.marks)}
                        </Show>
                      );
                    }}
                  </For>
                </div>
              )}
            </For>
          </div>
        )}
      </For>
    </div>
  );
}
