import { isEmbedded } from '../../embed/embed-frame.ts';
import { applyWhiteboardRemoved, applyWhiteboardsSnapshot } from '../../whiteboard/board-store.ts';
import { applyAgentChange, applyLoadedBoardTileDiff, applyLoadedBoardTiles, forgetLoadedTilesOf, resyncLoadedTilesIfBehind } from '../../whiteboard/board-agent-change-store.ts';
import type { DashboardHandlerTable } from '../core/message-dispatch-core.ts';

const messageHandlers = {
  'whiteboards-snapshot': (msg) => {
    if (isEmbedded()) return;
    applyWhiteboardsSnapshot(msg);
    resyncLoadedTilesIfBehind(new Map(msg.boards.map((board) => [board.id, board.version])));
  },
  'whiteboard-removed': (msg) => {
    forgetLoadedTilesOf(msg.boardId);
    applyWhiteboardRemoved(msg);
  },
  'whiteboard-tiles': (msg) => applyLoadedBoardTiles(msg),
  'whiteboard-tile-diff': (msg) => applyLoadedBoardTileDiff(msg),
  'whiteboard-agent-change': (msg) => applyAgentChange(msg),
} satisfies DashboardHandlerTable;

export { messageHandlers as whiteboardHandlers };
