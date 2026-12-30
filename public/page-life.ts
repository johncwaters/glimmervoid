import { z } from 'zod';
import { clock } from '#shared/clock.ts';
import { onControlSocketChange, sendLogLineIfConnected } from './control-ws.ts';
import { onSessionTick } from './session-card/session-tick.ts';
import { getPageLife, getUnsentLostPages, setPageLife, setUnsentLostPages } from './ui-prefs.ts';
import { describeBrowser } from './wake-timeline.ts';

const MAX_STEPS = 6;
const MAX_UNSENT_LOST_PAGES = 5;

const pageLifeSchema = z.object({
  bornAtMs: z.number(),
  lastAliveAtMs: z.number(),
  isVisible: z.boolean(),
  browser: z.string(),
  steps: z.array(z.object({ atMs: z.number(), text: z.string() })),
});

type PageLife = z.infer<typeof pageLifeSchema>;

let life: PageLife | null = null;

function parsePageLife(raw: string): PageLife | null {
  if (raw === '') return null;
  try {
    return pageLifeSchema.safeParse(JSON.parse(raw)).data ?? null;
  } catch {
    return null;
  }
}

function secondsText(durationMs: number): string {
  return `${Math.max(0, Math.round(durationMs / 1000))} s`;
}

function describeLostPage(lost: PageLife, nowMs: number): string {
  const steps = lost.steps.map((step) => `${step.text} ${secondsText(lost.lastAliveAtMs - step.atMs)} before`).join(', ');
  return `page ended without closing while ${lost.isVisible ? 'visible' : 'hidden'}, last alive ${secondsText(nowMs - lost.lastAliveAtMs)} before this load, open for ${secondsText(lost.lastAliveAtMs - lost.bornAtMs)}, ${lost.browser}; last steps: ${steps || 'none'}`;
}

function saveAlive(steps?: PageLife['steps']): void {
  if (!life) return;
  life = { ...life, steps: steps ?? life.steps, lastAliveAtMs: clock.nowMs(), isVisible: !document.hidden };
  setPageLife(JSON.stringify(life));
}

export function beginPageLife(): void {
  const nowMs = clock.nowMs();
  life = { bornAtMs: nowMs, lastAliveAtMs: nowMs, isVisible: !document.hidden, browser: describeBrowser(), steps: [] };
  saveAlive();
}

export function notePageStep(text: string): void {
  if (!life) return;
  saveAlive([...life.steps, { atMs: clock.nowMs(), text }].slice(-MAX_STEPS));
}

function keepLostPageUntilSent(line: string): void {
  console.warn(`[page-lost] ${line}`);
  setUnsentLostPages([...getUnsentLostPages(), line].slice(0, MAX_UNSENT_LOST_PAGES));
}

function sendLostPages(): void {
  const unsent = getUnsentLostPages();
  while (unsent[0] !== undefined && sendLogLineIfConnected('page-lost', unsent[0])) {
    unsent.shift();
    setUnsentLostPages(unsent);
  }
}

export function watchPageLife(): void {
  const lost = parsePageLife(getPageLife());
  if (lost) keepLostPageUntilSent(describeLostPage(lost, clock.nowMs()));
  beginPageLife();
  onSessionTick(() => saveAlive());
  onControlSocketChange((change) => { if (change === 'opened') sendLostPages(); });
}

export function endPageLife(): void {
  life = null;
  setPageLife('');
}
