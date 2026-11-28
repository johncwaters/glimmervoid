import type { SettingsSetting } from '#shared/settings/registry.ts';
import { openConfirmDialog } from '../session-card/modal.ts';
import { commitSetting, setFieldError } from './settings-save.ts';
import { setDraftDirty, storedValue, storedValues, viewMap } from './settings-panel-state.ts';
import { decideDraftKeydown, decideFieldCommit, decidePasswordCommit } from './settings-view-core.ts';
import type { ControlDraft } from './settings-view-core.ts';

type DraftFieldKind = 'text' | 'password' | 'number' | 'list';

interface FieldDraftBinding {
  syncFromStore(isReset: boolean): void;
}

export function attachFieldDraft(
  field: HTMLInputElement | HTMLTextAreaElement,
  setting: SettingsSetting,
  kind: DraftFieldKind,
  storedText: () => string,
): FieldDraftBinding {
  let draft: ControlDraft = { base: storedValue(setting), isDirty: false };
  const markClean = (base: unknown): void => {
    draft = { base, isDirty: false };
    setDraftDirty(setting.id, false);
  };
  const restore = (text: string): void => {
    if (field.value !== text) field.value = text;
    markClean(storedValue(setting));
    setFieldError(setting, null);
  };
  const commitPassword = (): void => {
    const decision = decidePasswordCommit(field.value);
    if (decision.kind === 'ignore') return;
    restore('');
    commitSetting(setting, decision.secret);
  };
  const commit = (): void => {
    if (kind === 'password') {
      commitPassword();
      return;
    }
    const isUnparsable = kind === 'number' && field instanceof HTMLInputElement && field.validity.badInput;
    const decision = decideFieldCommit(viewMap, setting, draft, field.value, storedValues, storedText(), isUnparsable);
    switch (decision.kind) {
      case 'invalid':
        setFieldError(setting, decision.error);
        return;
      case 'unchanged':
        restore(decision.restoreText);
        return;
      case 'confirm-danger':
        restore(decision.restoreText);
        openConfirmDialog({ title: decision.title, message: decision.message, confirmLabel: 'Save', danger: true, onConfirm: () => commitSetting(setting, decision.value) });
        return;
      case 'commit':
        markClean(decision.value);
        commitSetting(setting, decision.value);
    }
  };
  field.value = storedText();
  field.addEventListener('input', () => {
    draft.isDirty = true;
    setDraftDirty(setting.id, true);
  });
  field.addEventListener('blur', commit);
  field.addEventListener('keydown', (event) => {
    if (!(event instanceof KeyboardEvent)) return;
    const keyAction = decideDraftKeydown(event.key, event.shiftKey, event.isComposing, event.keyCode, kind === 'list');
    if (keyAction === 'ignore') return;
    event.preventDefault();
    if (keyAction === 'commit') {
      commit();
      return;
    }
    restore(storedText());
  });
  return {
    syncFromStore(isReset: boolean) {
      if (!isReset && draft.isDirty) return;
      markClean(storedValue(setting));
      const text = storedText();
      if (field.value !== text) field.value = text;
    },
  };
}
