import { SESSION_NAME_PATTERN, SESSION_NAME_RULE_TEXT } from '#shared/contracts/session.ts';
import renameSessionAction from '../state/actions/rename-session.ts';
import type { SessionUi } from './card-registry.ts';
import { sessionName, sessionUIs } from './card-registry.ts';
import { runSessionAction, sessionActionStatus, showSessionActionFailure } from './card-actions.ts';
import type { NameEdit, TitleEdit } from './card-titles-core.ts';
import setSessionTitleAction from '../state/actions/set-session-title.ts';

export function beginTitleEdit(sessionId: string): TitleEdit | null {
  const ui = sessionUIs.get(sessionId);
  if (!ui) return null;
  return {
    title: ui.nameSource === 'custom' ? sessionName(ui) : '',
    placeholder: ui.nameSource === 'configured' ? 'What is this session working on?' : sessionName(ui),
    save: (title) => { void runSessionAction(sessionId, setSessionTitleAction({ id: sessionId, title })); },
  };
}

function renameRefusalFor(ui: SessionUi, newName: string): string {
  if (ui.card.dataset.ephemeral !== undefined) return 'This session cannot be renamed';
  if (!SESSION_NAME_PATTERN.test(newName)) return SESSION_NAME_RULE_TEXT;
  const isTakenByAnother = [...sessionUIs.values()].some((other) => other !== ui && other.server === ui.server && other.nameSource === 'configured' && other.card.dataset.session === newName);
  return isTakenByAnother ? `Session "${newName}" already exists.` : '';
}

export function beginRename(sessionId: string, { returnsFocusToTerminal }: { returnsFocusToTerminal: boolean }): NameEdit | null {
  const ui = sessionUIs.get(sessionId);
  if (!ui) return null;
  const currentName = () => ui.nameSource === 'configured' ? sessionName(ui) : '';
  return {
    nameBefore: currentName(),
    currentName,
    refusalFor: (newName) => renameRefusalFor(ui, newName),
    showRefusal: (text) => sessionActionStatus(ui).show('error', text),
    rename: (newName) => {
      sessionActionStatus(ui).clear();
      void showSessionActionFailure(sessionId, renameSessionAction({ id: sessionId, newName })).then((result) => {
        if (result.ok) return;
        ui.nameField.show(sessionName(ui));
        ui.lentFields?.name.show(currentName());
      });
    },
    onFinished: (shownName) => {
      if (ui.nameSource !== 'configured') return ui.lentFields?.name.show('');
      ui.nameField.show(shownName);
      if (returnsFocusToTerminal) ui.term?.focus();
    },
  };
}
