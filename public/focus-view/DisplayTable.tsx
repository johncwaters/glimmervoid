import type { JSX } from '@solidjs/web';
import { For, Show, createSignal } from 'solid-js';
import type { DisplayElement, TableCell } from '#shared/contracts/session-displays.ts';
import { Meter } from '../ui/Meter.tsx';
import { Pressable } from '../ui/Pressable.tsx';
import { LinkedText } from './DisplayLinkedText.tsx';
import { displayCellText, meterToneOf, tableCellPartsOf } from './display-pane-core.ts';

function TableCellView(props: { cell: TableCell }): JSX.Element {
  const cell = () => tableCellPartsOf(props.cell);
  return (
    <>
      <LinkedText text={displayCellText(cell().value)} />
      <Show when={cell().bar !== undefined}><Meter value={(cell().bar ?? 0) / 100} tone={meterToneOf(cell().tone)} thickness="thin" /></Show>
    </>
  );
}

function TableRowView(props: { columns: readonly string[]; row: readonly TableCell[]; rowIndex: number; tableId: string }): JSX.Element {
  const [openColumn, setOpenColumn] = createSignal<number | null>(null);
  const detailId = () => `${props.tableId}-row-${props.rowIndex}-detail`;
  const openDetail = () => {
    const column = openColumn();
    return column === null ? undefined : tableCellPartsOf(props.row[column]).detail;
  };
  return (
    <>
      <tr data-open={openColumn() === null ? undefined : ''}>
        <For each={props.columns}>
          {(_column, columnIndex) => {
            const cell = () => tableCellPartsOf(props.row[columnIndex()]);
            return (
              <td data-numeric={typeof cell().value === 'number' ? '' : undefined} data-tone={cell().tone}>
                <Show when={cell().detail !== undefined} fallback={<TableCellView cell={cell()} />}>
                  <Pressable
                    class="display-table-detail-toggle"
                    aria-expanded={openColumn() === columnIndex() ? 'true' : 'false'}
                    aria-controls={detailId()}
                    onClick={() => setOpenColumn(openColumn() === columnIndex() ? null : columnIndex())}
                  >
                    <span class="display-table-detail-marker" aria-hidden="true" />
                    <TableCellView cell={cell()} />
                  </Pressable>
                </Show>
              </td>
            );
          }}
        </For>
      </tr>
      <Show when={openDetail()}>
        {(detail) => <tr class="display-table-detail" id={detailId()}><td colspan={props.columns.length}><LinkedText text={detail()} /></td></tr>}
      </Show>
    </>
  );
}

export function TableView(props: { elementId: string; element: Extract<DisplayElement, { type: 'table' }> }): JSX.Element {
  const isNumeric = (index: number) => props.element.rows.some((row) => typeof tableCellPartsOf(row[index]).value === 'number');
  return (
    <div class="display-table-scroll">
      <table class="display-table display-code-well">
        <thead class="display-code-head">
          <tr><For each={props.element.columns}>{(column, index) => <th data-numeric={isNumeric(index()) ? '' : undefined}>{column}</th>}</For></tr>
        </thead>
        <tbody>
          <Show when={props.element.rows.length === 0}><tr><td colspan={props.element.columns.length}>No rows</td></tr></Show>
          <For each={props.element.rows}>
            {(row, rowIndex) => <TableRowView columns={props.element.columns} row={row} rowIndex={rowIndex()} tableId={`display-table-${props.elementId}`} />}
          </For>
        </tbody>
      </table>
    </div>
  );
}
