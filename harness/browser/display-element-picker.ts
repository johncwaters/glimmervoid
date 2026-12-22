import assert from 'node:assert/strict';
import type { FrameLocator, Page } from 'playwright-core';
import { CARD_REGISTRY_URL, readGrid } from './probe.ts';
import { pollFor } from './review-changes.ts';

const PICKER_TIMEOUT_MS = 5000;
const DESKTOP_DISPLAY_BODY = '#focus-pane-display';

function pickTriggerFor(page: Page, displaySelector: string) {
  if (displaySelector === DESKTOP_DISPLAY_BODY) {
    return page.locator('.pane-group[data-pane="display"] [data-action="pick-display-element"]');
  }
  return page.locator(`${displaySelector} [data-action="pick-display-element"]`);
}

export async function readRefusedPreviewBasePath(page: Page, sessionId: string, port: number): Promise<string> {
  const pattern = new RegExp(`/frames/[A-Za-z0-9_-]+/previews/${sessionId}/${port}/`);
  return pollFor('the refused preview names its base path', PICKER_TIMEOUT_MS, async () => {
    const reading = await page.evaluate(readGrid, { sessionId, registryUrl: CARD_REGISTRY_URL });
    const joined = (reading?.lines ?? []).join('');
    return pattern.exec(joined)?.[0] ?? null;
  });
}

export async function verifyFilePageElementPicker(
  page: Page,
  displaySelector: string,
  livePage: FrameLocator,
  clearDraft: () => Promise<void>,
): Promise<void> {
  const trigger = pickTriggerFor(page, displaySelector);
  const pickingBar = page.locator(`${displaySelector} .display-picker-bar[data-phase="picking"]`);
  const pickedBar = page.locator(`${displaySelector} .display-picker-bar[data-phase="picked"]`);

  await trigger.click();
  await pickingBar.waitFor({ timeout: PICKER_TIMEOUT_MS });
  await page.keyboard.press('Escape');
  await pickingBar.waitFor({ state: 'detached', timeout: PICKER_TIMEOUT_MS });

  await trigger.click();
  await pickingBar.waitFor({ timeout: PICKER_TIMEOUT_MS });
  await livePage.locator('#add').click();
  await pickedBar.waitFor({ timeout: PICKER_TIMEOUT_MS });
  assert.equal(await pickedBar.locator('.display-picker-selector').textContent(), '#add');
  await pickedBar.locator('[data-action="paste-picked-element"]').click();
  await pickedBar.waitFor({ state: 'detached', timeout: PICKER_TIMEOUT_MS });
  await clearDraft();
}

export async function verifyPortPageElementPicker(
  page: Page,
  sessionId: string,
  displaySelector: string,
  runningApp: FrameLocator,
  shotPath: string,
): Promise<void> {
  const trigger = pickTriggerFor(page, displaySelector);
  const pickingBar = page.locator(`${displaySelector} .display-picker-bar[data-phase="picking"]`);
  const pickedBar = page.locator(`${displaySelector} .display-picker-bar[data-phase="picked"]`);

  await trigger.click();
  await pickingBar.waitFor({ timeout: PICKER_TIMEOUT_MS });
  await runningApp.locator('#label').click();
  await pickedBar.waitFor({ timeout: PICKER_TIMEOUT_MS });
  assert.equal(await pickedBar.locator('.display-picker-selector').textContent(), '#label');
  await pickedBar.locator('.display-picker-note').fill('Make this label larger');
  await page.screenshot({ path: shotPath });
  await pickedBar.locator('[data-action="send-picked-element"]').click();
  await pickedBar.waitFor({ state: 'detached', timeout: PICKER_TIMEOUT_MS });
  await pollFor('the sent picked element reaches the agent and sets its task title', PICKER_TIMEOUT_MS, async () => {
    const title = await page.evaluate(async ({ id, registryUrl }) => {
      const imported: unknown = await import(registryUrl);
      if (typeof imported !== 'object' || imported === null) return null;
      const registry = imported as { sessionUIs?: unknown };
      if (!(registry.sessionUIs instanceof Map)) return null;
      const sessionUi: unknown = registry.sessionUIs.get(id);
      if (typeof sessionUi !== 'object' || sessionUi === null) return null;
      const taskTitle = (sessionUi as { taskTitle?: unknown }).taskTitle;
      return typeof taskTitle === 'string' ? taskTitle : null;
    }, { id: sessionId, registryUrl: CARD_REGISTRY_URL });
    return title?.includes('Picked element from Display') ? true : null;
  });
}
