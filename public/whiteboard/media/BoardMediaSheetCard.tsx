import { For, Show, createMemo } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { SHEET_UNREAD_TEXT, sheetCardRowsOf } from '../board-media-layer-core.ts';
import type { SheetHeadData } from '../board-media-layer-core.ts';

interface BoardMediaSheetCardProps {
  mime: string;
  head: SheetHeadData | null | undefined;
}

export function BoardMediaSheetCard(props: BoardMediaSheetCardProps): JSX.Element {
  const rows = createMemo(() => (props.head ? sheetCardRowsOf(props.head.text, props.head.isWhole, props.mime) : null));

  return (
    <div ref={(element) => { element.inert = true; }} class="wb-media-sheet">
      <Show when={props.head === null}>
        <p class="wb-media-doc-unread">{SHEET_UNREAD_TEXT}</p>
      </Show>
      <Show when={rows()}>
        {(tableRows) => (
          <table class="wb-media-sheet-table">
            <tbody>
              <For each={tableRows()} keyed={false}>
                {(row, rowIndex) => (
                  <tr>
                    <For each={row()} keyed={false}>
                      {(cell) => (
                        <Show when={rowIndex === 0} fallback={<td>{cell()}</td>}>
                          <th>{cell()}</th>
                        </Show>
                      )}
                    </For>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
        )}
      </Show>
    </div>
  );
}
