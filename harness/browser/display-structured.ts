import assert from 'node:assert/strict';
import path from 'node:path';
import type { Locator, Page } from 'playwright-core';
import { pollFor } from './review-changes.ts';

const VIEW_TIMEOUT_MS = 5000;
const REFUSAL_SETTLE_MS = 800;

interface StructuredElementsOptions {
  page: Page;
  displaySelector: string;
  projectDirectory: string;
  shotPrefix: string;
  showFromAgent: (command: string) => Promise<void>;
}

export async function writePictures(projectDirectory: string): Promise<void> {
  const sharp = (await import('sharp')).default;
  await sharp({ create: { width: 320, height: 180, channels: 3, background: '#f84d4c' } }).png().toFile(path.join(projectDirectory, 'display-before.png'));
  await sharp({ create: { width: 320, height: 180, channels: 3, background: '#3fb950' } }).png().toFile(path.join(projectDirectory, 'display-after.png'));
  await sharp({ create: { width: 390, height: 844, channels: 3, background: '#4a78c2' } }).png().toFile(path.join(projectDirectory, 'display-tall.png'));
  await sharp({ create: { width: 90, height: 60, channels: 3, background: '#c28f4a' } }).png().toFile(path.join(projectDirectory, 'display-small.png'));
  await sharp({ create: { width: 1600, height: 400, channels: 3, background: '#7a4ac2' } }).png().toFile(path.join(projectDirectory, 'display-wide.png'));
}

type PictureSize = readonly [number, number];

function isWithinOnePixel(size: PictureSize, expected: PictureSize): boolean {
  return Math.abs(size[0] - expected[0]) <= 1 && Math.abs(size[1] - expected[1]) <= 1;
}

function aspectOf(size: PictureSize): number {
  return size[0] / size[1];
}

async function verifyPictureSizes(view: Locator): Promise<void> {
  const pictures = view.locator('.display-image-picture');
  const pictureSizes = (): Promise<PictureSize[]> => pictures.evaluateAll((images) => images.map((image) => [Math.round(image.getBoundingClientRect().width), Math.round(image.getBoundingClientRect().height)] as const));
  const reservedSizes = await pictureSizes();
  await pollFor('every picture loads', VIEW_TIMEOUT_MS, async () => ((await pictures.evaluateAll((images) => images.every((image) => (image as HTMLImageElement).naturalWidth > 0))) ? true : null));
  const loadedSizes = await pictureSizes();
  assert.equal(loadedSizes.length, 5, 'the view draws its five pictures');
  assert.ok(loadedSizes.every((size, pictureIndex) => isWithinOnePixel(size, reservedSizes[pictureIndex] as PictureSize)), `each picture reserves its size before it loads: reserved ${JSON.stringify(reservedSizes)}, loaded ${JSON.stringify(loadedSizes)}`);
  const [galleryTall, galleryWide, tall, small, wide] = loadedSizes as [PictureSize, PictureSize, PictureSize, PictureSize, PictureSize];
  assert.ok(isWithinOnePixel(galleryTall, [111, 240]), 'a tall gallery picture is drawn at the gallery height');
  assert.ok(galleryWide[0] <= 320 && Math.abs(aspectOf(galleryWide) - 16 / 9) < 0.05, 'a gallery picture under the gallery height is never drawn larger than its own size');
  assert.ok(isWithinOnePixel(tall, [259, 560]), 'a tall picture stops at the height cap');
  assert.deepEqual(small, [90, 60], 'a small picture is not stretched');
  const viewBox = await view.boundingBox();
  assert.ok(viewBox !== null && wide[0] <= viewBox.width, 'a wide picture stays inside the view');
  assert.ok(Math.abs(aspectOf(wide) - 4) < 0.1, 'a wide picture keeps its aspect');
}

export async function verifyStructuredElements({ page, displaySelector, projectDirectory, shotPrefix, showFromAgent }: StructuredElementsOptions): Promise<void> {
  await writePictures(projectDirectory);
  await showFromAgent('display-structured');
  const view = page.locator(`${displaySelector} .display-view[aria-label="Structured kit"]`);
  await view.waitFor({ timeout: VIEW_TIMEOUT_MS });
  await verifyPictureSizes(view);
  const checklist = view.locator('.display-checklist');
  assert.equal(await checklist.getByRole('checkbox', { name: 'Run tests' }).count(), 1);
  const readingSizes = await checklist.locator('.display-checklist-label, .display-checklist-detail').evaluateAll((items) =>
    items.map((item) => getComputedStyle(item).fontSize),
  );
  const bodySize = await view.evaluate((element) => getComputedStyle(element).getPropertyValue('--type-body').trim());
  assert.deepEqual(readingSizes, [bodySize, bodySize], 'interactive checklist instructions and details use body size');
  const labels = view.locator('.display-bar-label, .display-flow-node-label');
  assert.equal(await labels.count(), 6, 'the chart and flow show every platform');
  await pollFor('chart and flow labels fit without clipping their distinguishing suffixes', VIEW_TIMEOUT_MS, async () => {
    const fit = await labels.evaluateAll((items) => items.every((item) => {
      const box = item.getBoundingClientRect();
      const row = item.parentElement?.getBoundingClientRect();
      return row && box.width > 0 && item.scrollWidth <= item.clientWidth && item.scrollHeight <= item.clientHeight
        && box.top >= row.top && box.bottom <= row.bottom;
    }));
    return fit ? true : null;
  });
  const codeBox = await view.locator('.display-qr .ui-qr').boundingBox();
  assert.deepEqual([codeBox?.width, codeBox?.height], [176, 176], 'a QR code keeps one size');
  assert.equal(await view.locator('.display-qr a.display-link').getAttribute('href'), 'https://example.com/pair', 'the address in the code opens as a link under it');
  assert.equal(await view.locator('.display-choice[data-recommended] .ui-tag').textContent(), 'Recommended', 'the recommended choice says so');
  assert.equal(await view.locator('.display-table th').first().textContent(), '', 'a table header may be blank');
  assert.deepEqual(await view.locator('.display-table td[data-tone]').evaluateAll((cells) => cells.map((cell) => cell.getAttribute('data-tone'))), ['good', 'bad', 'bad'], 'table cells carry their tone');
  assert.equal(await view.locator('.display-table td .ui-meter').count(), 2, 'a cell with a bar draws it');
  await view.screenshot({ path: `${shotPrefix}--structured.png` });
  await showFromAgent('display-qr-too-long');
  await page.waitForTimeout(REFUSAL_SETTLE_MS);
  assert.equal(await view.count(), 1, 'a QR text over the byte limit is refused and the shown view stays');
}
