import type { JSX } from '@solidjs/web';
import { mountIsland } from '../../ui/island.ts';
import { CREDENTIAL_OPT_OUT_ATTRIBUTES } from '../../ui/text-input-core.ts';

interface BoardTitleInputOptions {
  initialTitle: string;
  maxLength: number;
  onCommit: (title: string) => void;
  onCancel: () => void;
  onBlur: () => void;
}

interface MountedBoardTitleInput {
  input: HTMLInputElement;
  dispose: () => void;
}

function BoardTitleInput(props: BoardTitleInputOptions & { onRef: (input: HTMLInputElement) => void }): JSX.Element {
  return (
    <input
      ref={(element) => {
        element.value = props.initialTitle;
        props.onRef(element);
      }}
      type="text"
      class="wb-title-input"
      maxlength={props.maxLength}
      aria-label="Box title"
      autocomplete="off"
      data-bwignore={CREDENTIAL_OPT_OUT_ATTRIBUTES['data-bwignore']}
      data-1p-ignore={CREDENTIAL_OPT_OUT_ATTRIBUTES['data-1p-ignore']}
      data-lpignore={CREDENTIAL_OPT_OUT_ATTRIBUTES['data-lpignore']}
      data-form-type={CREDENTIAL_OPT_OUT_ATTRIBUTES['data-form-type']}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          props.onCancel();
          return;
        }
        if (event.key !== 'Enter') return;
        event.preventDefault();
        props.onCommit(event.currentTarget.value.trim());
      }}
      onBlur={props.onBlur}
    />
  );
}

export function mountBoardTitleInput(
  canvas: HTMLElement,
  options: BoardTitleInputOptions,
): MountedBoardTitleInput {
  const host = (<div />) as HTMLDivElement;
  canvas.append(host);
  let inputElement: HTMLInputElement | undefined;
  const disposeIsland = mountIsland(
    host,
    () => (
      <BoardTitleInput
        initialTitle={options.initialTitle}
        maxLength={options.maxLength}
        onCommit={options.onCommit}
        onCancel={options.onCancel}
        onBlur={options.onBlur}
        onRef={(element) => { inputElement = element; }}
      />
    ),
    { lifecycleHost: document.body },
  );
  if (!inputElement) {
    disposeIsland();
    host.remove();
    throw new Error('BoardTitleInput failed to mount input element');
  }
  return {
    input: inputElement,
    dispose: () => {
      disposeIsland();
      host.remove();
    },
  };
}
