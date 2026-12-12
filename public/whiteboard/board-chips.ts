import { requestOpenBoard } from './board-store.ts';

let openBoardsView: () => void = () => {};

export function setBoardsViewOpener(open: () => void): void {
  openBoardsView = open;
}

export function openBoardForSession(boardId: string, sessionId: string | null): void {
  requestOpenBoard(boardId, sessionId);
  openBoardsView();
}
