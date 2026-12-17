import { CopyButton } from '../../ui/CopyButton.tsx';
import { mountIsland } from '../../ui/island.ts';

export function mountBoardLinkCopyButton(url: string): HTMLElement {
  const host = (<span />) as HTMLSpanElement;
  mountIsland(host, () => (
    <CopyButton
      text={() => url}
      label="Copy link"
      variant="secondary"
      size="small"
    />
  ));
  return host;
}
