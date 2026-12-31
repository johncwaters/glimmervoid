import type { DisplayCommentDecision, DisplayComments } from '#shared/contracts/display-components.ts';

type CommentDraft = DisplayComments['drafts'][number];

type CommentPart = { kind: 'markdown'; text: string } | { kind: 'folded'; summary: string; text: string };

const DETAILS_BLOCK = /^<details>\s*(?:<summary>([\s\S]*?)<\/summary>)?([\s\S]*?)<\/details>[ \t]*$/gim;
const HTML_TAG = /<\/?[a-z][^>]*>/gi;

export function commentPartsOf(body: string): CommentPart[] {
  const parts: CommentPart[] = [];
  let textStart = 0;
  for (const block of body.matchAll(DETAILS_BLOCK)) {
    parts.push({ kind: 'markdown', text: body.slice(textStart, block.index) });
    parts.push({ kind: 'folded', summary: (block[1] ?? '').replace(HTML_TAG, '').trim() || 'Details', text: block[2] ?? '' });
    textStart = block.index + block[0].length;
  }
  parts.push({ kind: 'markdown', text: body.slice(textStart) });
  return parts.filter((part) => part.kind === 'folded' || part.text.trim() !== '');
}

export function commentHeadingOf(draft: Pick<CommentDraft, 'to'>): string {
  return draft.to === undefined ? 'New comment' : `Reply to ${draft.to}`;
}

export function decisionTagOf(decision: DisplayCommentDecision): { text: string; tone: 'accent' | 'neutral' } {
  if (!decision.isApproved) return { text: 'Skipped', tone: 'neutral' };
  return { text: decision.body === undefined ? 'Approved' : 'Edited', tone: 'accent' };
}
