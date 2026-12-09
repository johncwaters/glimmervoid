type InputBufferMode = 'hidden' | 'holding' | 'recovered';

export interface InputBufferSnapshot {
  mode: InputBufferMode;
  previewText: string;
}

interface InputBufferViewModel {
  isVisible: boolean;
  statusText: string;
  previewText: string;
  canSend: boolean;
}

export function decideInputBufferMode(input: {
  hasPendingEntries: boolean;
  isHoldingVisible: boolean;
  recoveredText: string;
}): InputBufferMode {
  if (input.hasPendingEntries && input.isHoldingVisible) return 'holding';
  if (input.recoveredText !== '') return 'recovered';
  return 'hidden';
}

export function inputBufferViewModelOf(snapshot: InputBufferSnapshot): InputBufferViewModel {
  if (snapshot.mode === 'hidden') {
    return { isVisible: false, statusText: '', previewText: '', canSend: false };
  }
  if (snapshot.mode === 'holding') {
    return {
      isVisible: true,
      statusText: 'Held while reconnecting. Sends automatically.',
      previewText: snapshot.previewText,
      canSend: false,
    };
  }
  return {
    isVisible: true,
    statusText: 'Unsent text recovered from before reload.',
    previewText: snapshot.previewText,
    canSend: true,
  };
}
