import { isParagraphMark, parseCriticMarkup } from '../doc-editor/markup-core.ts';
import type { MarkSegment } from '../doc-editor/markup-core.ts';

export interface PenMarkView {
  isPilcrow: boolean;
  struckText: string;
  addedText: string;
  highlightedText: string;
  noteCode: string;
  noteBody: string;
}

export interface PlaceheldMark {
  view: PenMarkView;
  rawSource: string;
}

export type PlaceheldPart = { kind: 'text'; text: string } | { kind: 'mark'; mark: PlaceheldMark };

const PLACEHOLDER_OPEN = String.fromCharCode(0xe010);
const PLACEHOLDER_CLOSE = String.fromCharCode(0xe011);
const PLACEHOLDER_PATTERN = new RegExp(`${PLACEHOLDER_OPEN}(\\d+)${PLACEHOLDER_CLOSE}`, 'g');

function penMarkViewOf(mark: MarkSegment): PenMarkView {
  const isPilcrow = isParagraphMark(mark);
  const note = isPilcrow ? null : mark.note;
  return {
    isPilcrow,
    struckText: mark.markKind === 'deletion' || mark.markKind === 'substitution' ? mark.oldText : '',
    addedText: mark.markKind === 'insertion' || mark.markKind === 'substitution' ? mark.newText : '',
    highlightedText: mark.markKind === 'highlight' ? mark.oldText : '',
    noteCode: note?.code ?? '',
    noteBody: note?.body ?? '',
  };
}

export function placeholdMarks(source: string): { placeheldSource: string; marks: PlaceheldMark[] } {
  const marks: PlaceheldMark[] = [];
  const pieces = parseCriticMarkup(source).map((segment) => {
    if (segment.kind === 'text') return segment.text;
    marks.push({ view: penMarkViewOf(segment), rawSource: source.slice(segment.start, segment.end) });
    return `${PLACEHOLDER_OPEN}${marks.length - 1}${PLACEHOLDER_CLOSE}`;
  });
  return { placeheldSource: pieces.join(''), marks };
}

export function placeheldPartsOf(text: string, marks: readonly PlaceheldMark[]): PlaceheldPart[] {
  const parts: PlaceheldPart[] = [];
  let copiedUpTo = 0;
  for (const match of text.matchAll(PLACEHOLDER_PATTERN)) {
    const mark = marks[Number(match[1])];
    if (!mark) continue;
    if (match.index > copiedUpTo) parts.push({ kind: 'text', text: text.slice(copiedUpTo, match.index) });
    parts.push({ kind: 'mark', mark });
    copiedUpTo = match.index + match[0].length;
  }
  if (copiedUpTo < text.length) parts.push({ kind: 'text', text: text.slice(copiedUpTo) });
  return parts;
}

export function holdsPlaceholder(text: string): boolean {
  return text.includes(PLACEHOLDER_OPEN);
}
