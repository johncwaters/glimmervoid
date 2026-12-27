import { unrefTimer } from '../shared/timer-deps.ts';
import { hintFor, promptHintsFor, SUPERVISION_LINE, toolHookFactsOf } from './core/session-routes.ts';
import type { CommandHint, HintedCommand, HintId, PromptHint } from './core/session-routes.ts';
import type { AgentCommand } from '../shared/contracts/session.ts';

type CommandNoteOutcome = 'shown' | 'followed' | 'ran';

interface SessionPromptNotesPort {
  canUseToolHookContext: () => boolean;
  onCommandNote: (command: AgentCommand, outcome: CommandNoteOutcome) => void;
}

interface SessionPromptNotes {
  readonly ranCommands: ReadonlySet<string>;
  armSupervision(canRunHelpCommand: boolean, packContextLines: readonly string[]): void;
  holdResumePrompt(resumePrompt: string | null): void;
  takeHeldResumePrompt(explicitPrompt: string | null | undefined): string | null;
  openingPromptFor(initialPrompt: string | null, isConversationOpened: boolean): string | null;
  armResumeNote(note: string | null): void;
  armResumeNoteFallback(timeoutMs: number, onFallback: (note: string) => void): void;
  dropResumeNote(): void;
  pendingResumeNote(): string | null;
  takeResumeNote(): string | null;
  noteCommandRan(command: AgentCommand): void;
  takeCommandHint(event: string, payload: Record<string, unknown>, answers: (command: HintedCommand) => boolean): CommandHint | null;
  queuePromptHint(prompt: unknown): void;
  takePromptNotes(keepsHint: (command: HintedCommand) => boolean): string[];
  forgetHints(): void;
  dispose(): void;
}

function createComebackPrompts() {
  let heldResumePrompt: string | null = null;
  let hasComeBack = false;

  return {
    holdResumePrompt(resumePrompt: string | null): void {
      heldResumePrompt = resumePrompt;
      hasComeBack = true;
    },
    takeHeldResumePrompt(explicitPrompt: string | null | undefined): string | null {
      const resolved = explicitPrompt !== undefined ? explicitPrompt : heldResumePrompt;
      heldResumePrompt = null;
      return resolved;
    },
    openingPromptFor(initialPrompt: string | null, isConversationOpened: boolean): string | null {
      return hasComeBack && isConversationOpened ? null : initialPrompt;
    },
  };
}

function recordCommandHint(
  shownHintCommands: Set<HintedCommand>,
  command: HintedCommand,
  outcome: 'shown' | 'followed',
  onCommandNote: SessionPromptNotesPort['onCommandNote'],
): void {
  if (outcome === 'shown' && shownHintCommands.has(command)) return;
  if (outcome === 'shown') shownHintCommands.add(command);
  onCommandNote(command, outcome);
}

function createSessionPromptNotes(port: SessionPromptNotesPort): SessionPromptNotes {
  let pendingSupervisionLine: string | null = null;
  let pendingPackContextLines: readonly string[] = [];
  let pendingResumeNoteValue: string | null = null;
  let resumeNoteAwaitingTurn: string | null = null;
  let fallbackTimer: NodeJS.Timeout | null = null;
  const comebackPrompts = createComebackPrompts();
  const hintedIds = new Set<HintId>();
  const shownHintCommands = new Set<HintedCommand>();
  const ranCommands = new Set<string>();
  let queuedCommandHints: PromptHint[] = [];

  function clearFallbackTimer(): void {
    if (!fallbackTimer) return;
    clearTimeout(fallbackTimer);
    fallbackTimer = null;
  }

  const noteCommandHint = (command: HintedCommand, outcome: 'shown' | 'followed') => recordCommandHint(shownHintCommands, command, outcome, port.onCommandNote);

  function armSupervision(canRunHelpCommand: boolean, packContextLines: readonly string[]): void {
    pendingSupervisionLine = canRunHelpCommand ? SUPERVISION_LINE : null;
    pendingPackContextLines = packContextLines;
  }

  function armResumeNote(note: string | null): void {
    clearFallbackTimer();
    pendingResumeNoteValue = note;
    resumeNoteAwaitingTurn = note;
  }

  function dropResumeNote(): void {
    pendingResumeNoteValue = null;
    resumeNoteAwaitingTurn = null;
    clearFallbackTimer();
  }

  function armResumeNoteFallback(timeoutMs: number, onFallback: (note: string) => void): void {
    clearFallbackTimer();
    if (resumeNoteAwaitingTurn === null) return;
    fallbackTimer = setTimeout(() => {
      fallbackTimer = null;
      const resumeNote = resumeNoteAwaitingTurn;
      if (resumeNote === null) return;
      onFallback(resumeNote);
    }, timeoutMs);
    unrefTimer(fallbackTimer);
  }

  function noteCommandRan(command: AgentCommand): void {
    if (ranCommands.has(command)) return;
    const followedHint = [...shownHintCommands].find((shown) => shown === command);
    ranCommands.add(command);
    port.onCommandNote(command, 'ran');
    if (followedHint !== undefined) noteCommandHint(followedHint, 'followed');
  }

  function takeCommandHint(event: string, payload: Record<string, unknown>, answers: (command: HintedCommand) => boolean): CommandHint | null {
    const facts = toolHookFactsOf(event, payload);
    if (facts === null) return null;
    const hint = hintFor(facts, { answers, hintedIds, ranCommands });
    if (hint === null) return null;
    hintedIds.add(hint.id);
    if (!port.canUseToolHookContext()) {
      queuedCommandHints.push(hint);
      return null;
    }
    noteCommandHint(hint.command, 'shown');
    return hint;
  }

  function queuePromptHint(prompt: unknown): void {
    for (const hint of promptHintsFor(prompt, { hintedIds, ranCommands })) {
      hintedIds.add(hint.id);
      queuedCommandHints.push(hint);
    }
  }

  function takePromptNotes(keepsHint: (command: HintedCommand) => boolean): string[] {
    const keptHints = queuedCommandHints.filter((hint) => keepsHint(hint.command));
    const notes = [pendingSupervisionLine, ...pendingPackContextLines, ...keptHints.map((hint) => hint.text)].filter((note) => note !== null);
    pendingSupervisionLine = null;
    pendingPackContextLines = [];
    queuedCommandHints = [];
    for (const hint of keptHints) noteCommandHint(hint.command, 'shown');
    return notes;
  }

  function forgetHints(): void {
    hintedIds.clear();
    shownHintCommands.clear();
    ranCommands.clear();
    queuedCommandHints = [];
  }

  function dispose(): void {
    dropResumeNote();
    pendingSupervisionLine = null;
    pendingPackContextLines = [];
    comebackPrompts.takeHeldResumePrompt(null);
    queuedCommandHints = [];
  }

  return {
    get ranCommands() { return ranCommands; },
    armSupervision,
    ...comebackPrompts,
    armResumeNote,
    armResumeNoteFallback,
    dropResumeNote,
    pendingResumeNote: () => resumeNoteAwaitingTurn,
    takeResumeNote: () => {
      const resumeNote = pendingResumeNoteValue;
      pendingResumeNoteValue = null;
      return resumeNote;
    },
    noteCommandRan,
    takeCommandHint,
    queuePromptHint,
    takePromptNotes,
    forgetHints,
    dispose,
  };
}

export { createSessionPromptNotes };
export type { CommandNoteOutcome, SessionPromptNotes };
