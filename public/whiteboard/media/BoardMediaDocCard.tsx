import { Match, Switch } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { parsePlanMarkdown } from '../../plan/plan-markdown-core.ts';
import { renderPlanBlocks } from '../../plan/PlanRender.tsx';
import { DOC_UNREAD_TEXT, openingOf, SCREENPLAY_MIME } from '../board-media-layer-core.ts';
import { holdsPlaceholder, placeheldPartsOf, placeholdMarks } from '../pen-mark-core.ts';
import type { PlaceheldMark } from '../pen-mark-core.ts';
import { penMarkHostOf } from '../PenMark.tsx';
import { BoardMediaScreenplay } from './BoardMediaScreenplay.tsx';

export type PreparedBoardDoc =
  | { kind: 'loading' }
  | { kind: 'unread' }
  | { kind: 'screenplay'; placeheldSource: string; marks: readonly PlaceheldMark[] }
  | { kind: 'markdown'; rendered: HTMLElement };

interface BoardMediaDocCardProps {
  mime: string;
  prepared: PreparedBoardDoc;
}

function renderedDocOpening(docText: string): HTMLElement {
  const rendered = renderPlanBlocks(parsePlanMarkdown(docText));
  for (const identified of rendered.querySelectorAll('[id]')) identified.removeAttribute('id');
  return rendered;
}

function drawPenMarksIn(rendered: HTMLElement, marks: readonly PlaceheldMark[]): HTMLElement {
  const walker = document.createTreeWalker(rendered, NodeFilter.SHOW_TEXT);
  const placeheldTextNodes: Text[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node instanceof Text && holdsPlaceholder(node.data)) placeheldTextNodes.push(node);
  }
  for (const textNode of placeheldTextNodes) {
    const isLiteral = textNode.parentElement?.closest('code, pre') !== null;
    textNode.replaceWith(...placeheldPartsOf(textNode.data, marks).map((part): Node | string => {
      if (part.kind === 'text') return part.text;
      return isLiteral ? part.mark.rawSource : penMarkHostOf(part.mark.view);
    }));
  }
  return rendered;
}

export function prepareBoardDoc(mime: string, docText: string | null): PreparedBoardDoc {
  if (docText === null) return { kind: 'unread' };
  const { placeheldSource, marks } = placeholdMarks(openingOf(docText));
  if (mime === SCREENPLAY_MIME) return { kind: 'screenplay', placeheldSource, marks };
  return { kind: 'markdown', rendered: drawPenMarksIn(renderedDocOpening(placeheldSource), marks) };
}

export function BoardMediaDocCard(props: BoardMediaDocCardProps): JSX.Element {
  const isScreenplay = () => props.mime === SCREENPLAY_MIME;

  return (
    <div
      ref={(element) => { element.inert = true; }}
      class={['wb-media-doc', { 'wb-media-screenplay': isScreenplay() }]}
    >
      <Switch>
        <Match when={props.prepared.kind === 'unread'}>
          <p class="wb-media-doc-unread">{DOC_UNREAD_TEXT}</p>
        </Match>
        <Match when={props.prepared.kind === 'screenplay' ? props.prepared : null}>
          {(content) => (
            <BoardMediaScreenplay placeheldSource={content().placeheldSource} marks={content().marks} />
          )}
        </Match>
        <Match when={props.prepared.kind === 'markdown' ? props.prepared : null}>
          {(content) => <>{content().rendered}</>}
        </Match>
      </Switch>
    </div>
  );
}
