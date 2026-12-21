import { Dynamic } from '@solidjs/web';
import type { JSX } from '@solidjs/web';
import { Dialog } from '../ui/Dialog.tsx';
import { confirmDialogProps } from '../ui/dialog-core.ts';
import { mountIsland } from '../ui/island.ts';
import { trapTabWithin } from '../ui/modal-state.ts';

interface ModalOverlayMountOptions {
  dialogClass: string;
  closeOnBackdrop: boolean;
  onBackdropClose: () => void;
}

interface ConfirmDialogOptions {
  title: string;
  message: string;
  confirmLabel?: string;
  danger?: boolean;
  onConfirm?: () => void;
}

function ModalOverlay(props: {
  dialogClass: string;
  closeOnBackdrop: boolean;
  onBackdropClose: () => void;
  overlayRef: (element: HTMLDivElement) => void;
  dialogRef: (element: HTMLDivElement) => void;
}): JSX.Element {
  return (
    <Dynamic
      component="div"
      class="dialog-overlay"
      ref={props.overlayRef}
      onClick={(event: MouseEvent) => {
        if (!props.closeOnBackdrop || event.target !== event.currentTarget) return;
        props.onBackdropClose();
      }}
    >
      <Dynamic
        component="div"
        class={props.dialogClass}
        tabindex={-1}
        ref={props.dialogRef}
        onKeyDown={(event: KeyboardEvent) => trapTabWithin(event.currentTarget as HTMLElement, event)}
      />
    </Dynamic>
  );
}

export function mountModalOverlay(options: ModalOverlayMountOptions): {
  overlay: HTMLDivElement;
  dialog: HTMLDivElement;
  dispose: () => void;
} {
  const host = (<div />) as HTMLDivElement;
  document.body.appendChild(host);
  let overlay!: HTMLDivElement;
  let dialog!: HTMLDivElement;
  const disposeIsland = mountIsland(
    host,
    () => (
      <ModalOverlay
        dialogClass={options.dialogClass}
        closeOnBackdrop={options.closeOnBackdrop}
        onBackdropClose={options.onBackdropClose}
        overlayRef={(element) => { overlay = element; }}
        dialogRef={(element) => { dialog = element; }}
      />
    ),
  );
  const dispose = (): void => {
    disposeIsland();
    host.remove();
  };
  return { overlay, dialog, dispose };
}

export function mountConfirmDialog({
  title,
  message,
  confirmLabel = 'Confirm',
  danger = false,
  onConfirm,
}: ConfirmDialogOptions): void {
  const host = (<div />) as HTMLDivElement;
  document.body.appendChild(host);
  let disposeIsland = () => {};
  const unmount = () => {
    disposeIsland();
    host.remove();
  };
  const dialogOptions = confirmDialogProps({ title, message, confirmLabel, danger });
  disposeIsland = mountIsland(
    host,
    () => (
      <Dialog
        {...dialogOptions}
        open
        onConfirm={onConfirm}
        onClose={unmount}
      />
    ),
  );
}
