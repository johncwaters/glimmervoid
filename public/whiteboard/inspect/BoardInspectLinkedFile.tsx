import { createSignal } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { BoxMedia, LinkStateOfBox } from '#shared/contracts/whiteboard.ts';
import { Button } from '../../ui/Button.tsx';
import {
  actionSlugOf,
  EMPTY_LINK_PATH_HINT,
  LINK_PATH_MAX_LENGTH,
  linkedFileStateKey,
  linkedFileStatusText,
} from '../board-inspect-core.ts';
import type { FieldCommit } from '../board-inspect-core.ts';
import { BoardInspectInput } from './BoardInspectInput.tsx';

interface BoardInspectLinkedFileProps {
  media: BoxMedia;
  linkState: LinkStateOfBox | null;
  latestMedia: () => BoxMedia | null;
  set: FieldCommit;
}

export function BoardInspectLinkedFile(props: BoardInspectLinkedFileProps): JSX.Element {
  let pathInput: HTMLInputElement | undefined;
  const [statusOverride, setStatusOverride] = createSignal<string | null>(() => {
    void props.media.link?.path;
    void props.linkState?.text;
    void props.linkState?.state;
    return null;
  });

  const linkToPath = () => {
    const linkPath = pathInput?.value.trim() ?? '';
    const current = props.latestMedia();
    if (!current) return;
    if (!linkPath) {
      setStatusOverride(EMPTY_LINK_PATH_HINT);
      return;
    }
    setStatusOverride(null);
    props.set({ media: { ...current, link: { path: linkPath, syncedHash: null } } });
  };

  const unlinkFile = () => {
    const current = props.latestMedia();
    if (!current?.link) return;
    setStatusOverride(null);
    props.set({ media: { ...current, link: null } });
  };

  return (
    <div class="wb-inspect-list">
      <span class="wb-inspect-label">Linked file</span>
      <BoardInspectInput
        field="link-path"
        value={props.media.link?.path ?? ''}
        maxLength={LINK_PATH_MAX_LENGTH}
        placeholder="docs/plan.md"
        ariaLabel="Linked file path, relative to the code session worktree"
        inputRef={(element) => { pathInput = element; }}
      />
      <div class="wb-inspect-row">
        <Button
          ref={(buttonElement) => { buttonElement.dataset.field = 'link-file'; }}
          variant="quiet"
          size="small"
          label="Link"
          ariaLabel="Link this card to the file"
          action={actionSlugOf('Link')}
          onClick={linkToPath}
        />
        <Button
          ref={(buttonElement) => { buttonElement.dataset.field = 'unlink-file'; }}
          variant="quiet"
          size="small"
          label="Unlink"
          ariaLabel="Unlink this card from its file"
          action={actionSlugOf('Unlink')}
          disabled={!props.media.link}
          onClick={unlinkFile}
        />
      </div>
      <p
        class="wb-inspect-hint wb-inspect-link-status"
        data-link-state={linkedFileStateKey(props.media, props.linkState)}
        role="status"
      >
        {statusOverride() ?? linkedFileStatusText(props.media, props.linkState)}
      </p>
    </div>
  );
}
