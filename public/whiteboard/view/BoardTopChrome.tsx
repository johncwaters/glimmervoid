import { Show, onSettled, untrack } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { WHITEBOARD_LIMITS } from '#shared/contracts/whiteboard.ts';
import type { ActionStatusTone } from '../../action-status.ts';
import { createLineIcon, UNDO_ICON_PATH } from '../../svg-dom.ts';
import { ActionStatusLine } from '../../ui/ActionStatusLine.tsx';
import { Button } from '../../ui/Button.tsx';
import { Pressable } from '../../ui/Pressable.tsx';
import { labelIconPressable } from '../../ui/pressable.ts';
import { CREDENTIAL_OPT_OUT_ATTRIBUTES } from '../../ui/text-input-core.ts';
import { BoardMenu } from './BoardMenu.tsx';

const FIT_ICON_PATH = 'M2.5 6V2.5H6 M10 2.5h3.5V6 M13.5 10v3.5H10 M6 13.5H2.5V10';

export interface BoardLinkDisplay {
  path: string;
  text: string;
  state: string;
}

export interface BoardStatusDisplay {
  tone: ActionStatusTone | null;
  text: string;
}

export interface BoardTopChromeRefs {
  chrome: HTMLDivElement;
  boardIsland: HTMLDivElement;
  viewIsland: HTMLDivElement;
  boardMenuRoot: HTMLDivElement;
}

interface BoardTitleRenameProps {
  initialTitle: string;
  onFinish: (shouldSave: boolean, newTitle: string) => void;
}

function BoardTitleRenameInput(props: BoardTitleRenameProps): JSX.Element {
  const initialTitle = untrack(() => props.initialTitle);
  let inputElement: HTMLInputElement | undefined;
  let lifecycle: 'editing' | 'done' = 'editing';

  const finish = (shouldSave: boolean, value: string): void => {
    if (lifecycle === 'done') return;
    lifecycle = 'done';
    props.onFinish(shouldSave, value.trim());
  };

  onSettled(() => {
    if (!inputElement) return;
    inputElement.value = initialTitle;
    inputElement.focus();
    inputElement.select();
  });

  return (
    <input
      ref={(element) => { inputElement = element; }}
      type="text"
      class="wb-board-title-rename"
      maxlength={WHITEBOARD_LIMITS.title}
      aria-label="Board title"
      autocomplete="off"
      data-bwignore={CREDENTIAL_OPT_OUT_ATTRIBUTES['data-bwignore']}
      data-1p-ignore={CREDENTIAL_OPT_OUT_ATTRIBUTES['data-1p-ignore']}
      data-lpignore={CREDENTIAL_OPT_OUT_ATTRIBUTES['data-lpignore']}
      data-form-type={CREDENTIAL_OPT_OUT_ATTRIBUTES['data-form-type']}
      onBlur={(event) => finish(true, event.currentTarget.value)}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key !== 'Enter' && event.key !== 'Escape') return;
        event.preventDefault();
        finish(event.key === 'Enter', event.currentTarget.value);
      }}
    />
  );
}

interface BoardTopChromeProps {
  title: string;
  boardVersion: string;
  editedAge: string;
  link: BoardLinkDisplay | null;
  status: BoardStatusDisplay;
  toolHint: string | null;
  isTitleHidden: boolean;
  isRenaming: boolean;
  isToolbarDisabled: boolean;
  undoShortcut: string;
  hasLink: () => boolean;
  isPhoneLayout: () => boolean;
  onPresent: () => void;
  onLinkFolder: () => void;
  onUnlinkFolder: () => void;
  onBoardSettings: () => void;
  onDeleteBoard: () => void;
  onStartRename: () => void;
  onFinishRename: (shouldSave: boolean, newTitle: string) => void;
  onFit: () => void;
  onUndo: () => void;
  onRefs: (refs: Partial<BoardTopChromeRefs>) => void;
}

export function BoardTopChrome(props: BoardTopChromeProps): JSX.Element {
  return (
    <div ref={(element) => props.onRefs({ chrome: element })} class="wb-top-left">
      <div
        ref={(element) => props.onRefs({ boardIsland: element })}
        class="wb-island wb-island-board"
        role="toolbar"
        aria-label="Board"
      >
        <BoardMenu
          hasLink={props.hasLink}
          isPhoneLayout={props.isPhoneLayout}
          onPresent={props.onPresent}
          onRename={props.onStartRename}
          onLinkFolder={props.onLinkFolder}
          onUnlinkFolder={props.onUnlinkFolder}
          onBoardSettings={props.onBoardSettings}
          onDeleteBoard={props.onDeleteBoard}
          onMenuRootRef={(element) => props.onRefs({ boardMenuRoot: element })}
        />
        <Show
          when={props.isRenaming}
          fallback={(
            <Pressable
              class="wb-board-title pane-header-title"
              hidden={props.isTitleHidden}
              onClick={props.onStartRename}
            >
              {props.title}
            </Pressable>
          )}
        >
          <BoardTitleRenameInput
            initialTitle={props.title}
            onFinish={props.onFinishRename}
          />
        </Show>
        <span
          class="wb-board-meta pane-header-subtitle"
          data-board-version={props.boardVersion || undefined}
        >
          {props.editedAge}
        </span>
        <Pressable
          class="wb-board-link pane-header-subtitle"
          hidden={props.link === null}
          data-link-state={props.link?.state}
          onClick={props.onLinkFolder}
        >
          {props.link ? `${props.link.path}: ${props.link.text}` : ''}
        </Pressable>
        <ActionStatusLine class="wb-status" tone={props.status.tone} text={props.status.text} />
      </div>
      <div
        ref={(element) => props.onRefs({ viewIsland: element })}
        class="wb-island wb-island-view"
        role="toolbar"
        aria-label="View"
      >
        <Button
          variant="icon"
          label="Fit"
          icon={createLineIcon(FIT_ICON_PATH, '1.5')}
          action="fit-board"
          disabled={props.isToolbarDisabled}
          onClick={props.onFit}
          ref={(element) => {
            element.dataset.phoneVisible = '';
            labelIconPressable(element, 'Fit', 'Shift+1');
          }}
        />
        <Button
          variant="icon"
          label="Undo"
          icon={createLineIcon(UNDO_ICON_PATH, '1.5')}
          action="undo-board-edit"
          disabled={props.isToolbarDisabled}
          onClick={props.onUndo}
          ref={(element) => {
            labelIconPressable(element, 'Undo', props.undoShortcut);
          }}
        />
      </div>
      <p class="wb-tool-hint" aria-live="polite" hidden={props.toolHint === null}>
        {props.toolHint ?? ''}
      </p>
    </div>
  );
}
