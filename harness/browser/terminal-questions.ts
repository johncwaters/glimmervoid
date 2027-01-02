import assert from 'node:assert/strict';
import type { Page } from 'playwright-core';
import type { TerminalQuestion } from '../../public/gestures/gesture-types.ts';
import { ingest } from './attention.ts';

const STEP_TIMEOUT_MS = 20_000;
const START_SESSION_ID = 'mock-gv-3';

async function recordAnswers(page: Page): Promise<void> {
  await page.evaluate(() => {
    const answers: unknown[] = [];
    window.harnessAnswers = answers;
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function sendRecorded(this: WebSocket, payload: Parameters<WebSocket['send']>[0]) {
      const message: unknown = typeof payload === 'string' && payload.includes('answer-terminal-prompt') ? JSON.parse(payload) : null;
      if (typeof message !== 'object' || message === null || !('promptId' in message) || !('answer' in message) || !('requestId' in message)) {
        send.call(this, payload);
        return;
      }
      answers.push([message.promptId, message.answer]);
      if (!window.harnessTakesAnswers) {
        send.call(this, payload);
        return;
      }
      const reply = { type: 'session-action-result', requestId: message.requestId, ok: true, appliedSeq: 0 };
      queueMicrotask(() => { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(reply) })); });
    };
  });
}

async function setPrompt(page: Page, terminalPrompt: Record<string, unknown> | null, state: 'WAITING' | 'RUNNING' = 'WAITING', sessionId = START_SESSION_ID): Promise<void> {
  await ingest(page, [{ type: 'session-status', id: sessionId, session: sessionId, timestamp: Date.now(), transition: { from: 'RUNNING', to: state, event: 'prompt_detected' }, terminalPrompt }]);
}

function commandPrompt(summary: string): Record<string, unknown> & { promptId: string } {
  return { kind: 'permission', promptId: crypto.randomUUID(), summary };
}

function questionPrompt(question: string, options: string[]): TerminalQuestion {
  return { kind: 'question', promptId: crypto.randomUUID(), question, options };
}

async function readAnswers(page: Page): Promise<unknown[]> {
  return page.evaluate(() => window.harnessAnswers ?? []);
}

async function waitForAnswers(page: Page, expected: unknown[], message: string): Promise<void> {
  await page.waitForFunction((count) => window.harnessAnswers?.length === count, expected.length, { timeout: STEP_TIMEOUT_MS }).catch(() => undefined);
  assert.deepEqual(await readAnswers(page), expected, message);
}

async function verifyOverdueQuestion(page: Page): Promise<void> {
  await page.evaluate(() => { window.harnessAnswers?.splice(0); window.harnessTakesAnswers = true; });
  const prompt = questionPrompt('Which work should continue?', ['First task', 'Second task']);
  const card = page.locator('#focus-pane-display [aria-label="Waiting for your answer"]');
  await setPrompt(page, prompt);
  assert.equal(await card.count(), 0);
  await ingest(page, [{ type: 'session-status', id: START_SESSION_ID, session: START_SESSION_ID, timestamp: Date.now(), stateSince: Date.now() - 301_000, transition: { from: 'RUNNING', to: 'WAITING', event: 'prompt_detected' }, terminalPrompt: prompt }]);
  await card.getByText('Second task').click({ timeout: STEP_TIMEOUT_MS });
  assert.deepEqual(await readAnswers(page), []);
  await card.getByText('Send to agent').click({ timeout: STEP_TIMEOUT_MS });
  await waitForAnswers(page, [[prompt.promptId, { kind: 'option', optionIndex: 1, label: 'Second task' }]], 'Display answers the same live terminal question');
  await setPrompt(page, null, 'RUNNING');
  await card.waitFor({ state: 'detached', timeout: STEP_TIMEOUT_MS });
  await page.evaluate(() => { window.harnessTakesAnswers = false; });
}

export { recordAnswers, setPrompt, commandPrompt, questionPrompt, readAnswers, waitForAnswers, verifyOverdueQuestion, STEP_TIMEOUT_MS, START_SESSION_ID };
