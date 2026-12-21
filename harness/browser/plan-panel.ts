import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import type { Page } from 'playwright-core';
import type { ControlFaultController } from './continuity.ts';

const PANEL_TIMEOUT_MS = 15000;
const SOCKET_DOWN_MS = 4000;
const LATE_SEND_SETTLE_MS = 1500;
const CLOSED_SOCKET_TEXT = 'Not connected to the server';
const FEEDBACK_TEXT = 'Keep the old export beside it.';
const PLAN_RENDER_MODULE_URL = '/plan/PlanRender.tsx';
const PLAN_MARKDOWN_CORE_MODULE_URL = '/plan/plan-markdown-core.ts';
const ISLAND_MODULE_URL = '/ui/island.ts';

type PlanPanelFaults = Pick<ControlFaultController, 'dropControlSocketFor' | 'startCountingClientFrames' | 'stopCountingClientFrames'>;

interface RenderedPlanSample {
  links: Array<{ href: string | null; target: string | null; rel: string | null; text: string }>;
  fileRefs: string[];
  codeClasses: string[];
  scriptCount: number;
  headingId: string | null;
  textContent: string;
}

async function verifyPlanMarkdownDomSecurity(page: Page): Promise<void> {
  const { staticSample, islandSample } = await page.evaluate(
    async ({ renderUrl, coreUrl, islandUrl }) => {
      const [{ PlanDocument, renderPlanBlocks }, { parsePlanMarkdown }, { mountIsland }] = await Promise.all([
        import(renderUrl),
        import(coreUrl),
        import(islandUrl),
      ]);
      const markdown = [
        '# Heading One',
        '[web](https://example.com/path) [plain](http://example.org)',
        '[script](javascript:alert(1)) [payload](data:text/html;base64,abc)',
        '<script>alert(1)</script>',
        '[boards-view.ts](file:///wt/public/boards-view.ts#L516-L530) and [app.py](/abs/path/app.py:12) per the [setup guide](docs/setup.md#install)',
        '```js dialog-overlay\nalert(1)\n```',
        '```plan face" onclick="x\nbody\n```',
        '```<script>\nbody\n```',
      ].join('\n\n');
      const blocks = parsePlanMarkdown(markdown);
      const inspect = (root: Element): RenderedPlanSample => ({
        links: [...root.querySelectorAll('a')].map((anchor) => ({
          href: anchor.getAttribute('href'),
          target: anchor.getAttribute('target'),
          rel: anchor.getAttribute('rel'),
          text: anchor.textContent ?? '',
        })),
        fileRefs: [...root.querySelectorAll('span.plan-file-ref')].map((span) => span.textContent ?? ''),
        codeClasses: [...root.querySelectorAll('pre.plan-code > code')].map((code) => code.className),
        scriptCount: root.querySelectorAll('script').length,
        headingId: root.querySelector('h1.plan-heading')?.getAttribute('id') ?? null,
        textContent: root.textContent ?? '',
      });
      const staticRoot = renderPlanBlocks(blocks);
      const host = document.createElement('div');
      document.body.append(host);
      const dispose = mountIsland(host, () => PlanDocument({ blocks }));
      const islandRoot = host.querySelector('.plan-document');
      const samples = {
        staticSample: inspect(staticRoot),
        islandSample: islandRoot ? inspect(islandRoot) : null,
      };
      dispose();
      host.remove();
      return samples;
    },
    {
      renderUrl: PLAN_RENDER_MODULE_URL,
      coreUrl: PLAN_MARKDOWN_CORE_MODULE_URL,
      islandUrl: ISLAND_MODULE_URL,
    },
  );
  assert.ok(islandSample, 'PlanDocument mounts .plan-document inside an island');
  for (const [label, sample] of [['renderPlanBlocks', staticSample], ['PlanDocument', islandSample]] as const) {
    assert.deepEqual(
      sample.links,
      [
        { href: 'https://example.com/path', target: '_blank', rel: 'noopener noreferrer', text: 'web' },
        { href: 'http://example.org/', target: '_blank', rel: 'noopener noreferrer', text: 'plain' },
      ],
      `${label} keeps only safe http/https links with _blank and noopener noreferrer`,
    );
    assert.deepEqual(sample.fileRefs, ['boards-view.ts:516-530', 'app.py:12'], `${label} renders file refs as spans`);
    assert.deepEqual(sample.codeClasses, ['language-js', 'language-plan', ''], `${label} emits at most one safe language class`);
    assert.equal(sample.scriptCount, 0, `${label} never turns raw HTML into script elements`);
    assert.equal(sample.headingId, 'plan-h-heading-one', `${label} populates heading ids synchronously`);
    assert.match(sample.textContent, /<script>alert\(1\)<\/script>/, `${label} escapes raw HTML as text`);
    assert.doesNotMatch(sample.textContent, /javascript:|data:text/, `${label} drops unsafe URL schemes`);
  }
}

export async function verifyPlanPanel(page: Page, sessionId: string, faults: PlanPanelFaults): Promise<void> {
  await verifyPlanMarkdownDomSecurity(page);
  const panel = page.locator(`.session-card[data-id="${sessionId}"] > .plan-gate-panel`);
  const status = panel.locator('.plan-gate-status');
  const feedback = panel.getByLabel('Feedback for the agent');
  const approveButton = panel.getByRole('button', { name: 'Approve', exact: true });
  await approveButton.waitFor({ timeout: PANEL_TIMEOUT_MS });
  const planId = await panel.getAttribute('data-plan-id');
  await feedback.fill(FEEDBACK_TEXT);

  const sentDecisionCount = () => faults.stopCountingClientFrames().filter((frameType) => frameType === 'plan-decision').length;
  faults.startCountingClientFrames();
  const pressWhileClosed = async () => {
    await page.locator('#connection-status:not([data-state="connected"])').waitFor({ state: 'attached', timeout: SOCKET_DOWN_MS });
    await approveButton.dispatchEvent('click');
  };
  await Promise.all([faults.dropControlSocketFor(SOCKET_DOWN_MS), pressWhileClosed()]);
  await delay(LATE_SEND_SETTLE_MS);
  assert.equal(sentDecisionCount(), 0, 'a plan decision pressed on a closed control socket is never sent');
  await page.locator('#header-error-notice', { hasText: CLOSED_SOCKET_TEXT }).waitFor({ state: 'visible', timeout: PANEL_TIMEOUT_MS });
  assert.equal(await panel.count(), 1, 'the session card shows one plan panel after the reconnect');
  assert.equal(await panel.getAttribute('data-plan-id'), planId, 'the panel still shows the plan that was pressed');
  assert.equal(await status.textContent(), 'Waiting for your decision.');
  assert.equal(await feedback.inputValue(), FEEDBACK_TEXT, 'the typed feedback stays');
  assert.equal(await approveButton.isEnabled(), true, 'Approve is usable again');

  faults.startCountingClientFrames();
  await approveButton.click({ timeout: PANEL_TIMEOUT_MS });
  await status.getByText('Approved.', { exact: true }).waitFor({ timeout: PANEL_TIMEOUT_MS });
  await delay(LATE_SEND_SETTLE_MS);
  assert.equal(sentDecisionCount(), 1, 'the same press on the open control socket sends one plan decision');
}
