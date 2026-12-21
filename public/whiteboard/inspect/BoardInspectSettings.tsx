import { For, Show, createMemo, createUniqueId } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { WHITEBOARD_LIMITS } from '#shared/contracts/whiteboard.ts';
import type { Board, Op } from '#shared/contracts/whiteboard.ts';
import { customLegendLabelByKey, defaultWireStyleLabel, wireStyleKey } from '#shared/whiteboard-layout-core.ts';
import { Button } from '../../ui/Button.tsx';
import {
  actionSlugOf,
  legendStylesOf,
  legendWithLabel,
  wireStyleLabel,
} from '../board-inspect-core.ts';
import type { InspectChoice, WireStyle } from '../board-inspect-core.ts';
import { BoardInspectInput } from './BoardInspectInput.tsx';
import { BoardInspectSelect } from './BoardInspectSelect.tsx';

interface BoardInspectSettingsProps {
  board: Board;
  latestBoard: () => Board | null;
  codeSessionChoices: readonly InspectChoice[];
  onSendOps: (ops: Op[]) => void;
  onClose: () => void;
}

export function BoardInspectSettings(props: BoardInspectSettingsProps): JSX.Element {
  const captionInputId = `wb-inspect-caption-${createUniqueId()}`;
  const legendIdPrefix = `wb-inspect-legend-${createUniqueId()}`;
  const codeSessionOptions = createMemo(() => [{ value: '', text: 'None' }, ...props.codeSessionChoices]);
  const styles = createMemo(() => legendStylesOf(props.board));
  const customLabels = createMemo(() => customLegendLabelByKey(props.board.legend));

  const commitLegendStyle = (style: WireStyle, text: string): boolean => {
    const legend = props.latestBoard()?.legend ?? null;
    if (!legend) return false;
    props.onSendOps([{ op: 'board', legend: legendWithLabel(legend, style, text.trim()) }]);
    return true;
  };

  return (
    <>
      <h3 class="wb-inspect-heading">Board</h3>
      <Button
        ref={(buttonElement) => { buttonElement.dataset.field = 'board-settings-close'; }}
        variant="quiet"
        size="small"
        label="Close"
        ariaLabel="Close board settings"
        action={actionSlugOf('Close')}
        onClick={() => props.onClose()}
      />
      <label class="wb-inspect-field" for={captionInputId}>
        <span class="wb-inspect-label">Caption</span>
        <BoardInspectInput
          id={captionInputId}
          field="board-caption"
          value={props.board.caption ?? ''}
          maxLength={WHITEBOARD_LIMITS.caption}
          onCommit={(caption) => {
            props.onSendOps([{ op: 'board', caption: caption.trim() || null }]);
            return true;
          }}
        />
      </label>
      <BoardInspectSelect
        label="Code session"
        field="board-code-session"
        choices={codeSessionOptions()}
        value={props.board.codeSessionId ?? ''}
        onCommit={(sessionId) => props.onSendOps([{ op: 'board', codeSessionId: sessionId || null }])}
      />
      <div class="wb-inspect-list">
        <span class="wb-inspect-label">Legend</span>
        <Show
          when={styles().length > 0}
          fallback={<p class="wb-inspect-hint">Each wire style the board uses gets a legend label here.</p>}
        >
          <For each={styles()} keyed={(style) => wireStyleKey(style.tone, style.dashed)}>
            {(style, index) => {
              const legendInputId = () => `${legendIdPrefix}-${wireStyleKey(style().tone, style().dashed)}`;
              return (
                <label class="wb-inspect-field" for={legendInputId()}>
                  <span class="wb-inspect-label">{wireStyleLabel(style())}</span>
                  <BoardInspectInput
                    id={legendInputId()}
                    field={`legend-${index()}`}
                    value={customLabels().get(wireStyleKey(style().tone, style().dashed)) ?? ''}
                    maxLength={WHITEBOARD_LIMITS.legendLabel}
                    placeholder={defaultWireStyleLabel(style().tone, style().dashed) ?? 'not shown'}
                    ariaLabel={`Legend label for ${wireStyleLabel(style()).toLowerCase()} wires`}
                    onCommit={(text) => commitLegendStyle(style(), text)}
                  />
                </label>
              );
            }}
          </For>
        </Show>
      </div>
    </>
  );
}
