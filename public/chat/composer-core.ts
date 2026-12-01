import { isImeProcessingKeydown } from '../session-card/ime-core.ts';

const MAX_INPUT_HEIGHT_PX = 240;
export const SEND_ICON_PATH = 'M8 13V3M3.5 7.5L8 3l4.5 4.5';
export const STOP_ICON_PATH = 'M5 5h6v6H5z';

interface ComposerSlotState {
  readonly isSendDisabled: boolean;
  readonly isStopDisabled: boolean;
  readonly dataHasDraft: 'true' | 'false';
  readonly dataTurnRunning: 'true' | 'false';
}

interface ComposerKeydownInput {
  readonly key: string;
  readonly shiftKey: boolean;
  readonly isComposing: boolean;
  readonly keyCode?: number;
}

type ComposerKeydownDecision = 'submit' | 'none';

export function composerSlotStateOf(hasDraft: boolean, isTurnRunning: boolean): ComposerSlotState {
  return {
    isSendDisabled: !hasDraft,
    isStopDisabled: !isTurnRunning,
    dataHasDraft: hasDraft ? 'true' : 'false',
    dataTurnRunning: isTurnRunning ? 'true' : 'false',
  };
}

export function decideComposerKeydown(input: ComposerKeydownInput): ComposerKeydownDecision {
  if (input.key !== 'Enter' || input.shiftKey) return 'none';
  if (input.isComposing || isImeProcessingKeydown(input)) return 'none';
  return 'submit';
}

export function carriesFileTransferTypes(types: readonly string[]): boolean {
  return types.includes('Files');
}

export function computeFittedInputHeightPx(value: string, isConnected: boolean, scrollHeight: number): number | null {
  if (value === '' || !isConnected) return null;
  return Math.min(scrollHeight, MAX_INPUT_HEIGHT_PX);
}

export function draftWithRestoredText(restoredText: string, draft: string): string {
  if (draft.trim().length === 0) return restoredText;
  return `${restoredText}\n\n${draft}`;
}
