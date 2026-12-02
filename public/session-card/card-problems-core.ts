import type { AttentionNote } from '#shared/contracts/session.ts';

export interface AttentionNoteModel {
  text: string;
  othersText: string;
  newestAt: number;
}

export function attentionNoteModelOf(notes: readonly AttentionNote[], dismissedThrough: number): AttentionNoteModel | null {
  const newestNote = notes[0];
  if (!newestNote || newestNote.at <= dismissedThrough) return null;
  return { text: newestNote.note, othersText: notes.length > 1 ? `${notes.length - 1} more` : '', newestAt: newestNote.at };
}
