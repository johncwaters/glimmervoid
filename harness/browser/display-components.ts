import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { Locator, Page } from 'playwright-core';
import { COMPONENT_RULES, commandFor, type Limit, RULE_PAGE_FILE } from './display-component-rules.ts';
import { writePictures } from './display-structured.ts';
import { sendAgentCommand } from './display-pane.ts';

const VIEW_TIMEOUT_MS = 10_000;
const EDGE_TOLERANCE_PX = 2;
const ACTIONS = 'button:not([role="tab"]), a[href], summary';
const ONE: Limit = { max: 1, because: 'any component' };

interface ComponentRulesOptions {
  page: Page;
  sessionId: string;
  projectDirectory: string;
  isPhone: boolean;
  shotPrefix: string;
}

interface Surface {
  display: string;
  show: (command: string) => Promise<void>;
}

async function textEdgesOf(rows: Locator): Promise<number[]> {
  const lefts = await rows.evaluateAll((elements) => elements.flatMap((row) => {
    const lines: { left: number; middle: number }[] = [];
    const texts = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    for (let text = texts.nextNode(); text; text = texts.nextNode()) {
      if (!text.textContent?.trim() || !text.parentElement?.checkVisibility() || text.parentElement.closest('[aria-hidden="true"]')) continue;
      const range = document.createRange();
      range.selectNodeContents(text);
      for (const box of range.getClientRects()) {
        if (box.width <= 1 || box.height <= 1) continue;
        const line = lines.find(({ middle }) => box.top < middle && middle < box.bottom);
        if (line) line.left = Math.min(line.left, box.left);
        if (!line) lines.push({ left: box.left, middle: (box.top + box.bottom) / 2 });
      }
    }
    return lines.map(({ left }) => left);
  }));
  const edges: number[] = [];
  for (const left of lefts.toSorted((one, other) => one - other)) {
    if (left - (edges.at(-1) ?? -Infinity) > EDGE_TOLERANCE_PX) edges.push(Math.round(left));
  }
  return edges;
}

function actionsPerRow(rows: Locator): Promise<string[][]> {
  return rows.evaluateAll((elements, selector) => elements.map((row) => [row, ...row.querySelectorAll(selector)]
    .filter((control) => control.matches(selector) && control.checkVisibility())
    .map((control) => control.getAttribute('aria-label') ?? control.textContent?.trim() ?? '')), ACTIONS);
}

async function desktopSurface(page: Page, sessionId: string): Promise<Surface> {
  await page.locator(`.focus-rail .session-row[data-id="${sessionId}"] .session-row-glyph`).first().click();
  await page.locator(`#focus-pane-terminal .session-card[data-id="${sessionId}"]`).waitFor();
  return { display: '#focus-pane-display', show: (command) => sendAgentCommand(page, command) };
}

function phoneSurface(page: Page): Surface {
  return {
    display: '.phone-screen[data-screen="display"]',
    show: async (command) => {
      await page.locator('#phone-key-terminal').click();
      await page.locator('.phone-card-slot textarea.xterm-helper-textarea').focus();
      await page.keyboard.type(command);
      await page.keyboard.press('Enter');
      await page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); });
      await page.locator('#phone-key-display').click();
    },
  };
}

async function openDetails(view: Locator): Promise<void> {
  await view.locator('details:not([open]) > .ui-disclosure-summary, .display-table-detail-toggle[aria-expanded="false"]').evaluateAll((summaries) => { for (const summary of summaries) (summary as HTMLElement).click(); });
}

async function breaksOf(type: string, view: Locator): Promise<string[]> {
  const { row, columns = [row ?? ':scope'], edges: edgeLimit = ONE, actions: actionLimit = ONE } = COMPONENT_RULES[type as keyof typeof COMPONENT_RULES];
  const rows = row === null ? view : view.locator(row);
  await rows.first().waitFor({ timeout: VIEW_TIMEOUT_MS });
  const actions = await actionsPerRow(rows);
  await openDetails(view);
  const edgesByColumn = await Promise.all(columns.map(async (column) => ({ column, edges: await textEdgesOf(view.locator(column)) })));
  const busiest = actions.toSorted((one, other) => other.length - one.length)[0] ?? [];
  return [
    ...edgesByColumn.filter(({ edges }) => edges.length > edgeLimit.max).map(({ column, edges }) => `${type}: ${edges.length} text edges in ${column}, limit ${edgeLimit.max} for ${edgeLimit.because} (${edges.join(' ')})`),
    ...(busiest.length > actionLimit.max ? [`${type}: ${busiest.length} actions in a row, limit ${actionLimit.max} for ${actionLimit.because} (${busiest.join(', ')})`] : []),
  ];
}

export async function verifyComponentRules({ page, sessionId, projectDirectory, isPhone, shotPrefix }: ComponentRulesOptions): Promise<string> {
  await writePictures(projectDirectory);
  fs.writeFileSync(path.join(projectDirectory, RULE_PAGE_FILE), '<!doctype html><button>Add one</button>');
  const surface = isPhone ? phoneSurface(page) : await desktopSurface(page, sessionId);
  const breaks: string[] = [];
  for (const type of Object.keys(COMPONENT_RULES)) {
    await surface.show(commandFor(type));
    const view = page.locator(`${surface.display} .display-view[aria-label="${type}"]`);
    await view.waitFor({ timeout: VIEW_TIMEOUT_MS });
    breaks.push(...await breaksOf(type, view));
    await page.screenshot({ path: `${shotPrefix}--component-${type}.png` });
  }
  assert.deepEqual(breaks, [], breaks.join('; '));
  return `${Object.keys(COMPONENT_RULES).length} components keep their text edges and visible actions within their limits`;
}
