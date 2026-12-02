import type { JSX } from '@solidjs/web';
import { Button } from '../ui/Button.tsx';
import { CopyButton } from '../ui/CopyButton.tsx';
import { mountIsland } from '../ui/island.ts';

interface InstallDetailsDialogProps {
  titleId: string;
  detailsText: string;
  close: () => void;
}

function InstallDetailsDialog(props: InstallDetailsDialogProps): JSX.Element {
  return (
    <>
      <h3 class="dialog-title" id={props.titleId}>Dependency install details</h3>
      <pre class="dialog-report-body">{props.detailsText}</pre>
      <div class="dialog-actions">
        <CopyButton text={() => props.detailsText} action="copy-install-details" />
        <Button variant="secondary" label="Close" action="close-install-details" onClick={() => props.close()} />
      </div>
    </>
  );
}

export function mountInstallDetailsDialog(host: HTMLElement, props: InstallDetailsDialogProps): void {
  mountIsland(host, () => <InstallDetailsDialog {...props} />);
}
