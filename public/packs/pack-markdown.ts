import { parsePlanMarkdown } from '../plan/plan-markdown-core.ts';
import { renderPlanBlocks } from '../plan/plan-render.ts';

const FRONT_MATTER = /^---\r?\n[\s\S]*?\r?\n---\r?\n/;

export function packMarkdown(markdown: string): HTMLElement {
  return renderPlanBlocks(parsePlanMarkdown(markdown.replace(FRONT_MATTER, '')));
}
