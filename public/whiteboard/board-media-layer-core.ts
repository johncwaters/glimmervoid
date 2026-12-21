import { boardMediaOriginalFilename, WHITEBOARD_ASSET_ROUTE } from '#shared/contracts/whiteboard.ts';
import type { BoxMedia } from '#shared/contracts/whiteboard.ts';
import { parseSheetText, sheetDelimiterOfMime } from '#shared/sheet-csv-core.ts';

const DOC_CARD_TEXT_MAX_CHARS = 16 * 1024;
export const DOC_UNREAD_TEXT = 'This document could not be read.';
export const SHEET_UNREAD_TEXT = 'This sheet could not be read.';
const SHEET_CARD_MAX_ROWS = 40;
const SHEET_CARD_MAX_COLUMNS = 24;
export const SCREENPLAY_MIME = 'text/x-fountain';

export interface SheetHeadData {
  text: string;
  isWhole: boolean;
}

export function mediaOriginalUrlOf(media: Pick<BoxMedia, 'asset' | 'mime'>): string {
  return `${WHITEBOARD_ASSET_ROUTE}/${boardMediaOriginalFilename(media)}`;
}

export function openingOf(docText: string): string {
  if (docText.length <= DOC_CARD_TEXT_MAX_CHARS) return docText;
  const lastWholeLineEnd = docText.lastIndexOf('\n', DOC_CARD_TEXT_MAX_CHARS);
  return docText.slice(0, lastWholeLineEnd > 0 ? lastWholeLineEnd : DOC_CARD_TEXT_MAX_CHARS);
}

export function sheetCardRowsOf(headText: string, isWhole: boolean, mime: string): string[][] {
  const parsed = parseSheetText(headText, sheetDelimiterOfMime(mime), SHEET_CARD_MAX_ROWS + 1);
  const wholeRows = isWhole ? parsed.cells : parsed.cells.slice(0, -1);
  return wholeRows.slice(0, SHEET_CARD_MAX_ROWS).map((row) => row.slice(0, SHEET_CARD_MAX_COLUMNS));
}
