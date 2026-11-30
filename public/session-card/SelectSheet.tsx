import { onSettled } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { Button } from '../ui/Button.tsx';
import { mountIsland } from '../ui/island.ts';
import type { SessionUi } from './card-registry.ts';
import { copyLastOutput, copyScreen, readAllLines } from './touch-select.ts';

interface SelectSheetProps {
  screenText: string;
  onCopyScreen: () => void;
  onCopyOutput: () => void;
  onClose: () => void;
}

function SelectSheet(props: SelectSheetProps): JSX.Element {
  let textElement: HTMLPreElement | undefined;
  onSettled(() => {
    if (textElement) textElement.scrollTop = textElement.scrollHeight;
  });
  return (
    <div class="terminal-select-sheet" role="dialog" aria-label="Select text">
      <div class="terminal-select-sheet-actions">
        <Button variant="secondary" size="small" label="Copy screen" action="copy-screen" onClick={() => props.onCopyScreen()} />
        <Button variant="secondary" size="small" label="Copy output" action="copy-output" onClick={() => props.onCopyOutput()} />
      </div>
      <pre ref={(element) => { textElement = element; }} class="terminal-select-sheet-text">{props.screenText}</pre>
      <div class="terminal-select-sheet-footer">
        <Button variant="secondary" label="Close" action="close-select" onClick={() => props.onClose()} />
      </div>
    </div>
  );
}

export function openSelectSheet(ui: SessionUi): void {
  if (!ui.term) return;
  const screenText = readAllLines(ui.term).join('\n').trimEnd();
  const host = document.createElement('div');
  document.body.append(host);
  let disposeIsland = (): void => {};
  const close = (): void => {
    disposeIsland();
    host.remove();
  };
  disposeIsland = mountIsland(host, () => SelectSheet({
    screenText,
    onCopyScreen: () => copyScreen(ui),
    onCopyOutput: () => copyLastOutput(ui),
    onClose: close,
  }));
}
