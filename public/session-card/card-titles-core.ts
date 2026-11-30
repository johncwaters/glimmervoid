import { firstCodePoints } from '#shared/text.ts';
import { TASK_TITLE_MAX_LENGTH } from '#shared/contracts/session.ts';

export interface NameEdit {
  nameBefore: string;
  currentName: () => string;
  refusalFor: (newName: string) => string;
  showRefusal: (text: string) => void;
  rename: (newName: string) => void;
  onFinished: (shownName: string) => void;
}

export interface TitleEdit {
  title: string;
  placeholder: string;
  save: (title: string) => void;
}

type NameEditOutcome =
  | { kind: 'keep-editing'; refusal: string }
  | { kind: 'refuse'; shownName: string; refusal: string }
  | { kind: 'unchanged' | 'rename'; shownName: string };

export function nameEditOutcome(typedText: string, edit: NameEdit, keepsEditingOnRefusal: boolean): NameEditOutcome {
  const newName = typedText.trim();
  if (!newName || newName === edit.nameBefore) return { kind: 'unchanged', shownName: edit.currentName() };
  const refusal = edit.refusalFor(newName);
  if (!refusal) return { kind: 'rename', shownName: newName };
  if (keepsEditingOnRefusal) return { kind: 'keep-editing', refusal };
  return { kind: 'refuse', shownName: edit.currentName(), refusal };
}

export function titleToSave(typedText: string): string {
  return firstCodePoints(typedText.trim(), TASK_TITLE_MAX_LENGTH);
}

export function isTitleChanged(typedText: string, edit: TitleEdit): boolean {
  return titleToSave(typedText) !== edit.title;
}

export function titleCutToFit(typedText: string): string {
  return firstCodePoints(typedText, TASK_TITLE_MAX_LENGTH);
}
