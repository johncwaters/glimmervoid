import type { DisplayCommentDecision, DisplayComments } from '#shared/contracts/display-components.ts';
import { IMAGE_PLACEHOLDER, parsePlanMarkdown, planInlineText } from '../plan/plan-markdown-core.ts';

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

const WHOLE_QUOTE_MAX_CHARS = 280;
const QUOTE_CODE = '```[\\s\\S]*?(?:```|$)|`[^`\\n]*`';
const QUOTE_NOISE = '<!--[\\s\\S]*?(?:-->|$)|<\\/?(?:a|code)\\b[^>]*>';
const LINKED_IMAGE = '\\[!\\[([^\\]]*)\\]\\([^)]*\\)\\]\\(([^)]*)\\)';
const IMAGE = '!\\[([^\\]]*)\\]\\(([^)]*)\\)';
const QUOTE_MARKUP = new RegExp(`(${QUOTE_CODE})|${QUOTE_NOISE}|${LINKED_IMAGE}|${IMAGE}`, 'gi');

export function readableQuoteOf(quote: string): string {
  return quote.replace(QUOTE_MARKUP, (_markup: string, ...groups: (string | undefined)[]) => {
    const [code, badge, badgeTarget, alt, source] = groups;
    if (code !== undefined) return code;
    const target = badgeTarget ?? source;
    return target === undefined ? '' : `[${badge || alt || 'image'}](${target})`;
  });
}

export function quoteExcerptOf(quote: string): string | undefined {
  if (quote.length <= WHOLE_QUOTE_MAX_CHARS) return undefined;
  const lines = commentPartsOf(quote)
    .flatMap((part) => (part.kind === 'markdown' ? parsePlanMarkdown(part.text) : []))
    .flatMap((block) => (block.type === 'heading' || block.type === 'paragraph' ? [planInlineText(block.children).replaceAll(IMAGE_PLACEHOLDER, '').trim()] : []));
  return lines.filter(Boolean).join(' ').slice(0, WHOLE_QUOTE_MAX_CHARS).trim() || 'Long comment';
}

export function commentHeadingOf(draft: Pick<CommentDraft, 'to'>): string {
  return draft.to === undefined ? 'New comment' : `Reply to ${draft.to}`;
}

export function decisionTagOf(decision: DisplayCommentDecision): { text: string; tone: 'accent' | 'neutral' } {
  if (!decision.isApproved) return { text: 'Skipped', tone: 'neutral' };
  return { text: decision.body === undefined ? 'Approved' : 'Edited', tone: 'accent' };
}
