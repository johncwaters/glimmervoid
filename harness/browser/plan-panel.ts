import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import type { Page } from 'playwright-core';
import type { ControlFaultController } from './continuity.ts';

const PANEL_TIMEOUT_MS = 15000;
const SOCKET_DOWN_MS = 4000;
const LATE_SEND_SETTLE_MS = 1500;
const CLOSED_SOCKET_TEXT = 'Not connected to the server';
const FEEDBACK_TEXT = 'Keep the old export beside it.';

type PlanPanelFaults = Pick<ControlFaultController, 'dropControlSocketFor' | 'startCountingClientFrames' | 'stopCountingClientFrames'>;

export async function verifyPlanPanel(page: Page, sessionId: string, faults: PlanPanelFaults): Promise<void> {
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
