import { mountCardLine } from './CardLine.tsx';
import type { CardLine } from './CardLine.tsx';

export function mountFailureReasonLine(nextSibling: HTMLElement, failureReason: string): CardLine<string> {
  return mountCardLine('session-failure-reason', nextSibling, failureReason, (read) => <>{read()}</>);
}
