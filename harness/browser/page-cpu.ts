import type { Page } from 'playwright-core';
import { percentile } from '../load-cost/report-core.ts';

export async function nextFrame(page: Page): Promise<void> {
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
}

async function pageCpuMeterOf(page: Page): Promise<{ lapMs: () => Promise<number>; stop: () => Promise<void> }> {
  const session = await page.context().newCDPSession(page);
  await session.send('Performance.enable', { timeDomain: 'threadTicks' });
  const taskMsNow = async (): Promise<number> => {
    const taskDuration = (await session.send('Performance.getMetrics')).metrics.find(({ name }) => name === 'TaskDuration');
    if (!taskDuration) throw new Error('the browser reports no TaskDuration metric');
    return taskDuration.value * 1000;
  };
  let lastMs = await taskMsNow();
  return {
    lapMs: async () => {
      const nowMs = await taskMsNow();
      const spentMs = nowMs - lastMs;
      lastMs = nowMs;
      return spentMs;
    },
    stop: () => session.detach(),
  };
}

export async function pageCpuMsDuring(page: Page, work: () => Promise<unknown>): Promise<number> {
  const meter = await pageCpuMeterOf(page);
  await work();
  const spentMs = await meter.lapMs();
  await meter.stop();
  return spentMs;
}

export async function p95FrameCpuMsDuring(page: Page, work: (endFrame: () => Promise<void>) => Promise<unknown>): Promise<number> {
  const meter = await pageCpuMeterOf(page);
  const frameCpuMs: number[] = [];
  await work(async () => {
    await nextFrame(page);
    frameCpuMs.push(await meter.lapMs());
  });
  await meter.stop();
  return percentile(frameCpuMs, 0.95);
}
