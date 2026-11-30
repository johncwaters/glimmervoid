import type { JSX } from '@solidjs/web';
import { Button } from '../ui/Button.tsx';
import { mountCardLine } from './CardLine.tsx';
import type { CardLine } from './CardLine.tsx';
import type { AttentionNoteModel } from './card-problems-core.ts';

function AttentionNoteLine(props: { model: AttentionNoteModel; onDismiss: () => void }): JSX.Element {
  return (
    <>
      <p class="session-attention-note-text">{props.model.text}</p>
      <span class="session-attention-note-others">{props.model.othersText}</span>
      <Button variant="quiet" size="small" label="Dismiss" onClick={() => props.onDismiss()} />
    </>
  );
}

export function mountAttentionNoteLine(nextSibling: HTMLElement, model: AttentionNoteModel, onDismiss: () => void): CardLine<AttentionNoteModel> {
  return mountCardLine('session-attention-note', nextSibling, model, (read) => <AttentionNoteLine model={read()} onDismiss={onDismiss} />);
}
