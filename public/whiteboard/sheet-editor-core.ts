import type { ColumnRegular, DataType } from '@revolist/revogrid';
import { BOARD_WORKBOOK_MIME } from '#shared/contracts/whiteboard.ts';
import type { BoxMedia } from '#shared/contracts/whiteboard.ts';
import type { ParsedSheet } from '#shared/sheet-csv-core.ts';

export type SheetSaveOutcome =
  | { ok: true; asset: string }
  | { ok: false; isConflict: boolean; error: string | null };

type SheetSaveControlState = 'hidden' | 'disabled' | 'enabled';
export type SheetEditorPhase = 'idle' | 'close-pending' | 'saving' | 'saving-close-pending';

export const SHEET_UNREAD_TEXT = 'This sheet could not be read.';
export const SHEET_GONE_TEXT = 'This sheet is no longer on the board.';
const SHEET_CONFLICT_TEXT = 'The file changed since this sheet opened. Close and open the sheet again to load it; your edits here are not saved.';
const SHEET_UNSAVED_FALLBACK_TEXT = 'The sheet could not be saved.';
const WORKBOOK_READ_ONLY_TEXT = 'An XLSX workbook is read-only on a board.';
export const UNSAVED_TEXT = 'Unsaved changes';
export const UNSAVED_CLOSE_TEXT = 'Unsaved changes. Save them, or Close again to discard them.';

const DARK_BACKGROUND_LUMINANCE = 0.5;
const ORIGINAL_ROW_INDEX = '__sheetRowIndex';

function columnPropOf(columnIndex: number): string {
  return `c${columnIndex}`;
}

function columnLetterOf(columnIndex: number): string {
  const letter = String.fromCharCode(65 + (columnIndex % 26));
  return columnIndex < 26 ? letter : `${columnLetterOf(Math.floor(columnIndex / 26) - 1)}${letter}`;
}

function columnCountOf(parsed: ParsedSheet): number {
  return parsed.cells.reduce((widest, row) => Math.max(widest, row.length), 0);
}

export function columnsOf(parsed: ParsedSheet): ColumnRegular[] {
  const header = parsed.cells[0] ?? [];
  return Array.from({ length: columnCountOf(parsed) }, (_unused, columnIndex) => ({
    prop: columnPropOf(columnIndex),
    name: header[columnIndex] || columnLetterOf(columnIndex),
    sortable: true,
    filter: true,
    size: 160,
  }));
}

export function gridRowsOf(parsed: ParsedSheet): DataType[] {
  return parsed.cells.slice(1).map((row, bodyIndex) => {
    const gridRow: DataType = { [ORIGINAL_ROW_INDEX]: bodyIndex + 1 };
    row.forEach((cell, columnIndex) => { gridRow[columnPropOf(columnIndex)] = cell; });
    return gridRow;
  });
}

function cellTextOf(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value);
}

function editedRowOf(originalRow: readonly string[], gridRow: DataType, columnCount: number): string[] {
  const editedRow = [...originalRow];
  for (let columnIndex = 0; columnIndex < columnCount; columnIndex += 1) {
    const cell = cellTextOf(gridRow[columnPropOf(columnIndex)]);
    if (columnIndex < editedRow.length) {
      editedRow[columnIndex] = cell;
      continue;
    }
    if (cell === '') continue;
    while (editedRow.length < columnIndex) editedRow.push('');
    editedRow.push(cell);
  }
  return editedRow;
}

export function editedRowsOf(parsed: ParsedSheet, gridRows: readonly DataType[]): string[][] {
  const columnCount = columnCountOf(parsed);
  const gridRowByOriginalIndex = new Map(gridRows.map((gridRow) => [Number(gridRow[ORIGINAL_ROW_INDEX]), gridRow]));
  return parsed.cells.map((originalRow, rowIndex) => {
    const gridRow = gridRowByOriginalIndex.get(rowIndex);
    return gridRow ? editedRowOf(originalRow, gridRow, columnCount) : [...originalRow];
  });
}

function relativeLuminanceOf(cssColor: string): number {
  const channels = cssColor.match(/\d+(\.\d+)?/g)?.slice(0, 3).map(Number) ?? [255, 255, 255];
  const [red = 255, green = 255, blue = 255] = channels;
  return (0.2126 * red + 0.7152 * green + 0.0722 * blue) / 255;
}

export function gridThemeForBackground(cssColor: string): 'darkCompact' | 'compact' {
  return relativeLuminanceOf(cssColor) < DARK_BACKGROUND_LUMINANCE ? 'darkCompact' : 'compact';
}

export function isSavingPhase(phase: SheetEditorPhase): boolean {
  return phase === 'saving' || phase === 'saving-close-pending';
}

function isClosePendingPhase(phase: SheetEditorPhase): boolean {
  return phase === 'close-pending' || phase === 'saving-close-pending';
}

export function phaseAfterEdit(phase: SheetEditorPhase): SheetEditorPhase {
  return isSavingPhase(phase) ? 'saving' : 'idle';
}

export function phaseAfterCloseWarning(phase: SheetEditorPhase): SheetEditorPhase {
  return isSavingPhase(phase) ? 'saving-close-pending' : 'close-pending';
}

export function phaseAfterSaveStart(phase: SheetEditorPhase): SheetEditorPhase {
  return isClosePendingPhase(phase) ? 'saving-close-pending' : 'saving';
}

export function phaseAfterSaveEnd(phase: SheetEditorPhase, remainingEditCount: number): SheetEditorPhase {
  if (remainingEditCount === 0) return 'idle';
  return isClosePendingPhase(phase) ? 'close-pending' : 'idle';
}

export function saveControlStateOf(input: {
  media: BoxMedia | null;
  phase: SheetEditorPhase;
  unsavedEditCount: number;
  unsaveableText: string | null;
}): SheetSaveControlState {
  if (input.media?.mime === BOARD_WORKBOOK_MIME) return 'hidden';
  const canSave = !isSavingPhase(input.phase) && input.unsavedEditCount > 0 && input.unsaveableText === null;
  return canSave ? 'enabled' : 'disabled';
}

export function sheetReadOnlyTextOf(media: BoxMedia, unsaveableText: string | null): string | null {
  return media.mime === BOARD_WORKBOOK_MIME ? WORKBOOK_READ_ONLY_TEXT : unsaveableText;
}

export function workbookSheetNamesOf(media: BoxMedia | null): readonly string[] {
  return media?.mime === BOARD_WORKBOOK_MIME ? media.sheets : [];
}

export function sheetSaveFailureTextOf(outcome: Extract<SheetSaveOutcome, { ok: false }>): string {
  return outcome.isConflict ? SHEET_CONFLICT_TEXT : (outcome.error ?? SHEET_UNSAVED_FALLBACK_TEXT);
}

export function shouldDiscardAndClose(unsavedEditCount: number, phase: SheetEditorPhase): boolean {
  return unsavedEditCount === 0 || isClosePendingPhase(phase);
}

export function shouldFlushOnExternalClose(
  hasLoaded: boolean,
  phase: SheetEditorPhase,
  unsavedEditCount: number,
  unsaveableText: string | null,
): boolean {
  return hasLoaded && phase === 'idle' && unsavedEditCount > 0 && unsaveableText === null;
}
