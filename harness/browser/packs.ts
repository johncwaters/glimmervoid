import type { Page } from 'playwright-core';
import type { ServerMessage } from '../../shared/contracts/control-messages.ts';
import type { PacksStatus } from '../../shared/contracts/control/pack-messages.ts';
import type { clearHeaderError } from '../../public/action-status.ts';
import type { packsSnapshot } from '../../public/state/collections/packs.ts';
import type { ingestControlMessage } from '../../public/state/ingest.ts';
import type { currentSeq } from '../../public/state/seq.ts';

const PACKS_COLLECTION_URL = '/state/collections/packs.ts';
const INGEST_MODULE_URL = '/state/ingest.ts';
const SEQ_MODULE_URL = '/state/seq.ts';
const ACTION_STATUS_MODULE_URL = '/action-status.ts';

export interface PacksCheckResult {
  ok: boolean;
  detail: string;
}

interface PacksCollectionModule {
  packsSnapshot: typeof packsSnapshot;
}

interface IngestModule {
  ingestControlMessage: typeof ingestControlMessage;
}

interface SeqModule {
  currentSeq: typeof currentSeq;
}

interface ActionStatusModule {
  clearHeaderError: typeof clearHeaderError;
}

async function openPacksView(page: Page): Promise<string | null> {
  const layout = await page.evaluate(() => document.documentElement.dataset.layout ?? 'desktop');
  if (layout === 'phone') {
    const moreButton = page.locator('button.phone-nav-item[aria-expanded]');
    await moreButton.waitFor({ state: 'visible', timeout: 5000 });
    await moreButton.click();
    const packsMenuItem = page.locator('button.phone-nav-menu-item[data-screen="packs"]');
    await packsMenuItem.waitFor({ state: 'visible', timeout: 5000 });
    await packsMenuItem.click();
  }
  if (layout !== 'phone') {
    const packsTab = page.locator('#tab-packs');
    await packsTab.waitFor({ state: 'visible', timeout: 5000 });
    await packsTab.click();
  }
  const packsBody = page.locator('.packs-body');
  await packsBody.waitFor({ state: 'visible', timeout: 5000 });
  return null;
}

async function verifyDetailKeepsInputAcrossPacksChange(page: Page): Promise<PacksCheckResult> {
  return page.evaluate(
    async ({ packsUrl, ingestUrl, seqUrl }: { packsUrl: string; ingestUrl: string; seqUrl: string }) => {
      const packsMod = (await import(packsUrl)) as Partial<PacksCollectionModule>;
      const ingestMod = (await import(ingestUrl)) as Partial<IngestModule>;
      const seqMod = (await import(seqUrl)) as Partial<SeqModule>;
      if (typeof packsMod.packsSnapshot !== 'function' || typeof ingestMod.ingestControlMessage !== 'function' || typeof seqMod.currentSeq !== 'function') {
        return { ok: false, detail: 'packs state modules are missing expected exports' };
      }
      const packsSnapshot = packsMod.packsSnapshot;
      const ingestControlMessage = ingestMod.ingestControlMessage;
      const currentSeq = seqMod.currentSeq;

      const probePackName = 'probe-settings-pack';
      const typedValue = 'typed before the change';
      const currentStatus = packsSnapshot();
      const originalStatus = currentStatus ? (JSON.parse(JSON.stringify(currentStatus)) as PacksStatus) : null;
      const originalSend = WebSocket.prototype.send;

      const waitForCondition = async (predicate: () => boolean, timeoutMs: number, description: string): Promise<string | null> => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (predicate()) return null;
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        return `timed out waiting for ${description}`;
      };

      const findProbeCard = (): HTMLElement | undefined => [...document.querySelectorAll<HTMLElement>('.packs-card[data-pack-state]')]
        .find((card) => card.querySelector('.packs-card-name')?.textContent?.startsWith(probePackName));

      const statusWithProbe = (description: string): PacksStatus & { seq: number } => ({
        type: 'packs-status',
        seq: currentSeq() + 1,
        packs: [
          {
            name: probePackName,
            version: 1,
            description,
            dir: '/tmp/probe-settings-pack',
            state: 'approved',
            fingerprint: 'fp-probe-settings-approved',
            files: ['pack.json'],
            needs: [],
            missingRequires: [],
            prFlows: null,
            themes: [],
            previewDataUrl: null,
            panels: [],
            launchers: [],
            sessions: null,
            statusUrls: [],
            agent: null,
            mcpServers: [],
            hooks: [],
            settings: [{ key: 'PROBE_TOKEN', label: 'Probe token', kind: 'text', hint: null, isOptional: false, commands: [] }],
            jobs: [],
            community: null,
            engine: null, workers: [],
            errors: [],
            isPlacedByHand: true,
          },
        ],
        sources: [],
        themes: [],
        panels: [],
        launchers: [],
        providers: [],
        warnings: [],
      });

      try {
        WebSocket.prototype.send = function sendWithProbeSettings(this: WebSocket, outgoingMessage: Parameters<WebSocket['send']>[0]): void {
          const outgoingFrame = typeof outgoingMessage === 'string' ? (JSON.parse(outgoingMessage) as { type?: unknown; pack?: unknown; requestId?: unknown }) : null;
          if (outgoingFrame?.type !== 'pack-settings-get' || outgoingFrame.pack !== probePackName) {
            originalSend.call(this, outgoingMessage);
            return;
          }
          const settingsReply = {
            type: 'pack-settings-result',
            requestId: outgoingFrame.requestId,
            ok: true,
            settings: { manager: null, valuesByKey: {}, secretStateByKey: {}, missingKeys: ['PROBE_TOKEN'] },
          };
          setTimeout(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(settingsReply) })), 0);
        };

        ingestControlMessage(statusWithProbe('Settings probe before the change') as ServerMessage);
        const cardError = await waitForCondition(
          () => findProbeCard() !== undefined,
          2000,
          `${probePackName} card`,
        );
        if (cardError) return { ok: false, detail: cardError };
        findProbeCard()?.click();

        const settingsInputSelector = '.pack-page .pack-settings input';
        const inputError = await waitForCondition(
          () => document.querySelector<HTMLInputElement>(settingsInputSelector)?.disabled === false,
          3000,
          'the pack settings field to be enabled after its settings were read',
        );
        if (inputError) return { ok: false, detail: inputError };

        const settingsInput = document.querySelector<HTMLInputElement>(settingsInputSelector);
        const findFilesFold = (): HTMLDetailsElement | undefined => [...document.querySelectorAll<HTMLDetailsElement>('.pack-page details')]
          .find((fold) => fold.querySelector('summary')?.textContent?.trim() === 'Files');
        const details = findFilesFold();
        if (!settingsInput || !details) return { ok: false, detail: 'pack page is missing its settings field or its Files disclosure' };
        details.querySelector<HTMLElement>('summary')?.click();
        if (!details.open) return { ok: false, detail: 'Files did not open on a summary click' };
        settingsInput.focus();
        settingsInput.value = typedValue;
        settingsInput.dispatchEvent(new Event('input', { bubbles: true }));

        const changedDescription = 'Settings probe after the change';
        ingestControlMessage(statusWithProbe(changedDescription) as ServerMessage);
        const changeError = await waitForCondition(
          () => document.querySelector('.pack-page .pack-page-description')?.textContent === changedDescription,
          2000,
          'the pack page to show the changed description',
        );
        if (changeError) return { ok: false, detail: changeError };

        const inputAfterChange = document.querySelector<HTMLInputElement>(settingsInputSelector);
        const detailsAfterChange = findFilesFold();
        if (inputAfterChange !== settingsInput || !settingsInput.isConnected) return { ok: false, detail: 'a packs collection change replaced the pack settings field' };
        if (settingsInput.value !== typedValue) return { ok: false, detail: `a packs collection change lost the typed setting value (now "${settingsInput.value}")` };
        if (document.activeElement !== settingsInput) return { ok: false, detail: 'a packs collection change moved focus off the pack settings field' };
        if (detailsAfterChange !== details || !details.open) return { ok: false, detail: 'a packs collection change closed or replaced the Files disclosure' };
        return { ok: true, detail: 'pack page kept a typed setting, its focus and the open disclosure across a packs collection change' };
      } catch (caughtError) {
        const message = caughtError instanceof Error ? `${caughtError.name}: ${caughtError.message}` : String(caughtError);
        return { ok: false, detail: `uncaught error: ${message}` };
      } finally {
        WebSocket.prototype.send = originalSend;
        document.querySelector<HTMLElement>('.pack-page [data-action="back-to-packs"]')?.click();
        if (originalStatus) ingestControlMessage({ ...originalStatus, seq: currentSeq() + 1 } as ServerMessage);
      }
    },
    { packsUrl: PACKS_COLLECTION_URL, ingestUrl: INGEST_MODULE_URL, seqUrl: SEQ_MODULE_URL },
  );
}

async function verifyCatalogKeepsInputAcrossPacksChange(page: Page): Promise<PacksCheckResult> {
  return page.evaluate(
    async ({ packsUrl, ingestUrl, seqUrl }: { packsUrl: string; ingestUrl: string; seqUrl: string }) => {
      const packsMod = (await import(packsUrl)) as Partial<PacksCollectionModule>;
      const ingestMod = (await import(ingestUrl)) as Partial<IngestModule>;
      const seqMod = (await import(seqUrl)) as Partial<SeqModule>;
      if (typeof packsMod.packsSnapshot !== 'function' || typeof ingestMod.ingestControlMessage !== 'function' || typeof seqMod.currentSeq !== 'function') {
        return { ok: false, detail: 'packs state modules are missing expected exports' };
      }
      const packsSnapshot = packsMod.packsSnapshot;
      const ingestControlMessage = ingestMod.ingestControlMessage;
      const currentSeq = seqMod.currentSeq;

      const probePackName = 'probe-catalog-pack';
      const typedSearch = 'probe-catalog';
      const typedSourceUrl = 'https://github.com/example/half-typed';
      const currentStatus = packsSnapshot();
      const originalStatus = currentStatus ? (JSON.parse(JSON.stringify(currentStatus)) as PacksStatus) : null;
      const searchSelector = '.packs-header input.packs-search';
      const sourceUrlSelector = '.packs-sources .settings-view-pack-source-add input';
      const sourcesSelector = 'details.packs-sources';

      const waitForCondition = async (predicate: () => boolean, timeoutMs: number, description: string): Promise<string | null> => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (predicate()) return null;
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        return `timed out waiting for ${description}`;
      };

      const typeInto = (input: HTMLInputElement, text: string): void => {
        input.focus();
        input.value = text;
        input.dispatchEvent(new Event('input', { bubbles: true }));
      };

      const findProbeCard = (): HTMLElement | undefined => [...document.querySelectorAll<HTMLElement>('.packs-card[data-pack-state]')]
        .find((card) => card.querySelector('.packs-card-name')?.textContent?.startsWith(probePackName));

      const statusWithProbe = (description: string): PacksStatus & { seq: number } => ({
        type: 'packs-status',
        seq: currentSeq() + 1,
        packs: [
          {
            name: probePackName,
            version: 1,
            description,
            dir: '/tmp/probe-catalog-pack',
            state: 'approved',
            fingerprint: 'fp-probe-catalog-approved',
            files: ['pack.json'],
            needs: [],
            missingRequires: [],
            prFlows: null,
            themes: [],
            previewDataUrl: null,
            panels: [],
            launchers: [],
            sessions: null,
            statusUrls: [],
            agent: null,
            mcpServers: [],
            hooks: [],
            settings: [],
            jobs: [],
            community: null,
            engine: null, workers: [],
            errors: [],
            isPlacedByHand: true,
          },
        ],
        sources: [
          {
            url: 'https://github.com/example/probe-catalog-packs',
            slug: 'probe-catalog-source',
            dir: '/tmp/probe-catalog-source',
            isBuiltIn: false,
            packs: [],
            error: null,
          },
        ],
        themes: [],
        panels: [],
        launchers: [],
        providers: [],
        warnings: [],
      });

      const sourcesDisclosure = document.querySelector<HTMLDetailsElement>(sourcesSelector);
      const wasSourcesOpen = sourcesDisclosure?.open ?? false;
      try {
        ingestControlMessage(statusWithProbe('Catalog probe before the change') as ServerMessage);
        const cardError = await waitForCondition(() => findProbeCard() !== undefined, 2000, `${probePackName} card on the Packs tab`);
        if (cardError) return { ok: false, detail: cardError };

        const searchInput = document.querySelector<HTMLInputElement>(searchSelector);
        const sources = document.querySelector<HTMLDetailsElement>(sourcesSelector);
        if (!searchInput || !sources) return { ok: false, detail: 'Packs tab is missing its search box or its Sources disclosure' };
        typeInto(searchInput, typedSearch);
        if (!sources.open) sources.querySelector<HTMLElement>('summary')?.click();
        if (!sources.open) return { ok: false, detail: 'Sources did not open on a summary click' };
        const sourceUrlInput = document.querySelector<HTMLInputElement>(sourceUrlSelector);
        if (!sourceUrlInput) return { ok: false, detail: 'Sources is missing its Git URL field' };
        typeInto(sourceUrlInput, typedSourceUrl);

        const changedDescription = 'Catalog probe after the change';
        ingestControlMessage(statusWithProbe(changedDescription) as ServerMessage);
        const changeError = await waitForCondition(
          () => findProbeCard()?.querySelector('.packs-card-description')?.textContent === changedDescription,
          2000,
          'the probe card to show the changed description',
        );
        if (changeError) return { ok: false, detail: changeError };

        if (document.querySelector(searchSelector) !== searchInput || !searchInput.isConnected) return { ok: false, detail: 'a packs collection change replaced the Packs search box' };
        if (searchInput.value !== typedSearch) return { ok: false, detail: `a packs collection change lost the typed search (now "${searchInput.value}")` };
        if (document.querySelector(sourceUrlSelector) !== sourceUrlInput || !sourceUrlInput.isConnected) return { ok: false, detail: 'a packs collection change replaced the Sources Git URL field' };
        if (sourceUrlInput.value !== typedSourceUrl) return { ok: false, detail: `a packs collection change lost the half-typed source URL (now "${sourceUrlInput.value}")` };
        if (document.activeElement !== sourceUrlInput) return { ok: false, detail: 'a packs collection change moved focus off the Sources Git URL field' };
        if (document.querySelector(sourcesSelector) !== sources || !sources.open) return { ok: false, detail: 'a packs collection change closed or replaced the Sources disclosure' };
        return { ok: true, detail: 'Packs tab kept the typed search, a half-typed source URL with its focus and the open Sources across a packs collection change' };
      } catch (caughtError) {
        const message = caughtError instanceof Error ? `${caughtError.name}: ${caughtError.message}` : String(caughtError);
        return { ok: false, detail: `uncaught error: ${message}` };
      } finally {
        const searchInput = document.querySelector<HTMLInputElement>(searchSelector);
        if (searchInput) typeInto(searchInput, '');
        const sourceUrlInput = document.querySelector<HTMLInputElement>(sourceUrlSelector);
        if (sourceUrlInput) typeInto(sourceUrlInput, '');
        sourceUrlInput?.blur();
        const sources = document.querySelector<HTMLDetailsElement>(sourcesSelector);
        if (sources && sources.open !== wasSourcesOpen) sources.querySelector<HTMLElement>('summary')?.click();
        if (originalStatus) ingestControlMessage({ ...originalStatus, seq: currentSeq() + 1 } as ServerMessage);
      }
    },
    { packsUrl: PACKS_COLLECTION_URL, ingestUrl: INGEST_MODULE_URL, seqUrl: SEQ_MODULE_URL },
  );
}

async function verifyPanelNoticeKeepsFrame(page: Page): Promise<PacksCheckResult> {
  return page.evaluate(
    async ({ packsUrl, ingestUrl, seqUrl }: { packsUrl: string; ingestUrl: string; seqUrl: string }) => {
      const packsMod = (await import(packsUrl)) as Partial<PacksCollectionModule>;
      const ingestMod = (await import(ingestUrl)) as Partial<IngestModule>;
      const seqMod = (await import(seqUrl)) as Partial<SeqModule>;
      if (typeof packsMod.packsSnapshot !== 'function' || typeof ingestMod.ingestControlMessage !== 'function' || typeof seqMod.currentSeq !== 'function') {
        return { ok: false, detail: 'packs state modules are missing expected exports' };
      }
      const ingestControlMessage = ingestMod.ingestControlMessage;
      const currentSeq = seqMod.currentSeq;
      const currentStatus = packsMod.packsSnapshot();
      const originalStatus = currentStatus ? (JSON.parse(JSON.stringify(currentStatus)) as PacksStatus) : null;
      const probePackName = 'probe-panel-pack';
      const probeLabel = 'Probe panel';
      const frameSelector = `iframe.pack-panel-frame[title="${probeLabel}"]`;

      const waitForCondition = async (predicate: () => boolean, timeoutMs: number, description: string): Promise<string | null> => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (predicate()) return null;
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        return `timed out waiting for ${description}`;
      };

      const statusWithPanel = (description: string, entryUrl: string): PacksStatus & { seq: number } => ({
        type: 'packs-status',
        seq: currentSeq() + 1,
        packs: [
          {
            name: probePackName,
            version: 1,
            description,
            dir: '/tmp/probe-panel-pack',
            state: 'approved',
            fingerprint: 'fp-probe-panel-approved',
            files: ['pack.json'],
            needs: [],
            missingRequires: [],
            prFlows: null,
            themes: [],
            previewDataUrl: null,
            panels: [{ id: 'main', label: probeLabel, reads: ['theme'], acts: [] }],
            launchers: [],
            sessions: null,
            statusUrls: [],
            agent: null,
            mcpServers: [],
            hooks: [],
            settings: [],
            jobs: [],
            community: null,
            engine: null, workers: [],
            errors: [],
            isPlacedByHand: true,
          },
        ],
        sources: [],
        themes: [],
        panels: [
          { viewId: `pack:${probePackName}/main`, id: 'main', pack: probePackName, label: probeLabel, entryUrl, iconUrl: null, reads: ['theme'], acts: [], isAttentionRaised: false },
          { viewId: `pack:${probePackName}/icon`, id: 'icon', pack: probePackName, label: `${probeLabel} icon`, entryUrl, iconUrl: probeIconUrl, reads: [], acts: [], isAttentionRaised: false },
        ],
        launchers: [],
        providers: [],
        warnings: [],
      });

      const probeIconUrl = 'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 16 16%22%3E%3Ccircle cx=%228%22 cy=%228%22 r=%226%22/%3E%3C/svg%3E';
      const noticesBeside = (frame: HTMLIFrameElement): HTMLElement[] => [...(frame.parentElement?.querySelectorAll<HTMLElement>('.pack-panel-notice') ?? [])];

      try {
        ingestControlMessage(statusWithPanel('Panel probe before the change', 'about:blank#probe-first') as ServerMessage);
        const findOpenPanelButton = (): HTMLButtonElement | undefined => document.querySelector<HTMLButtonElement>('.pack-page button[data-action="pack-open-panel"]') ?? undefined;
        const detailsError = await waitForCondition(() => {
          const card = [...document.querySelectorAll<HTMLElement>('.packs-card[data-pack-state]')]
            .find((candidate) => candidate.querySelector('.packs-card-name')?.textContent?.startsWith(probePackName));
          if (findOpenPanelButton() === undefined) card?.click();
          return findOpenPanelButton() !== undefined;
        }, 3000, `${probePackName} page with an Open panel button`);
        if (detailsError) return { ok: false, detail: detailsError };
        findOpenPanelButton()?.click();
        const frameError = await waitForCondition(() => document.querySelector(frameSelector) !== null, 3000, 'the probe panel frame');
        if (frameError) return { ok: false, detail: frameError };
        const shownError = await waitForCondition(() => document.querySelector<HTMLIFrameElement>(frameSelector)?.checkVisibility() === true, 3000, 'the probe panel frame to show');
        if (shownError) return { ok: false, detail: `Open panel left the probe panel frame hidden: ${shownError}` };
        if (document.documentElement.dataset.layout === 'phone') {
          const menuGlyphOf = (panelId: string) => document.querySelector(`.phone-nav-menu-item[data-screen="pack:${probePackName}/${panelId}"] .phone-nav-glyph`);
          const lineIconPath = menuGlyphOf('main')?.querySelector('svg.line-icon path')?.getAttribute('d') ?? '';
          if (lineIconPath === '') return { ok: false, detail: 'the phone More menu row of a pack panel without an icon draws no line icon' };
          const packIcon = menuGlyphOf('icon')?.querySelector<HTMLImageElement>('img.pack-tab-icon');
          if (packIcon?.getAttribute('src') !== probeIconUrl || packIcon.referrerPolicy !== 'no-referrer') return { ok: false, detail: 'the phone More menu row of a pack panel with an icon does not draw that icon the way its desktop tab does' };
        }
        const firstFrame = document.querySelector<HTMLIFrameElement>(frameSelector);
        if (!firstFrame) return { ok: false, detail: 'the probe panel frame is missing' };

        const noticeError = await waitForCondition(() => noticesBeside(firstFrame).length > 0, 14000, 'the silent panel notice beside the probe frame');
        if (noticeError) return { ok: false, detail: `a silent pack panel never showed its notice: ${noticeError}` };
        let frameLoadsAfterNotice = 0;
        firstFrame.addEventListener('load', () => { frameLoadsAfterNotice += 1; });
        if (noticesBeside(firstFrame).length !== 1) return { ok: false, detail: `a silent pack panel shows ${noticesBeside(firstFrame).length} notices` };
        if (!noticesBeside(firstFrame)[0]?.textContent?.includes(`${probePackName}/main`)) return { ok: false, detail: 'the silent panel notice does not name the pack panel' };

        ingestControlMessage(statusWithPanel('Panel probe after the change', 'about:blank#probe-first') as ServerMessage);
        await new Promise((resolve) => setTimeout(resolve, 400));
        if (document.querySelector(frameSelector) !== firstFrame || !firstFrame.isConnected) return { ok: false, detail: 'a packs collection change replaced an unchanged pack panel frame' };
        if (frameLoadsAfterNotice > 0) return { ok: false, detail: 'showing the silent panel notice or a packs change reloaded the pack panel frame' };
        if (noticesBeside(firstFrame).length !== 1) return { ok: false, detail: 'a packs collection change dropped or doubled the silent panel notice' };

        ingestControlMessage(statusWithPanel('Panel probe after the change', 'about:blank#probe-second') as ServerMessage);
        const repointError = await waitForCondition(() => {
          const shownFrame = document.querySelector<HTMLIFrameElement>(frameSelector);
          return shownFrame !== null && shownFrame !== firstFrame;
        }, 3000, 'the repointed probe panel frame');
        if (repointError) return { ok: false, detail: repointError };
        const secondFrame = document.querySelector<HTMLIFrameElement>(frameSelector);
        if (!secondFrame || firstFrame.isConnected) return { ok: false, detail: 'repointing a pack panel left the old frame in place' };
        if (noticesBeside(secondFrame).length !== 0) return { ok: false, detail: 'repointing a pack panel kept the old silent notice' };
        return { ok: true, detail: 'a silent pack panel showed one notice without reloading its frame, kept both across a packs change, and dropped the notice on repoint' };
      } catch (caughtError) {
        const message = caughtError instanceof Error ? `${caughtError.name}: ${caughtError.message}` : String(caughtError);
        return { ok: false, detail: `uncaught error: ${message}` };
      } finally {
        document.querySelector<HTMLElement>('.pack-page [data-action="back-to-packs"]')?.click();
        if (originalStatus) ingestControlMessage({ ...originalStatus, seq: currentSeq() + 1 } as ServerMessage);
        location.hash = '#packs';
      }
    },
    { packsUrl: PACKS_COLLECTION_URL, ingestUrl: INGEST_MODULE_URL, seqUrl: SEQ_MODULE_URL },
  );
}

async function verifyPageReturnsToItsCard(page: Page): Promise<PacksCheckResult> {
  const layout = await page.evaluate(() => document.documentElement.dataset.layout ?? 'desktop');
  const lastCard = page.locator('.packs-list .packs-card').last();
  const packName = await lastCard.getAttribute('data-pack-name');
  await lastCard.scrollIntoViewIfNeeded();
  const readListScrollTop = () => page.evaluate(() => document.querySelector('.packs-content')?.closest('.view-panel')?.scrollTop ?? -1);
  const scrollTopBefore = await readListScrollTop();
  await lastCard.click();
  await page.locator('.pack-page-name', { hasText: packName ?? '' }).waitFor({ state: 'visible', timeout: 5000 });
  if (await page.locator('.packs-list').isVisible()) return { ok: false, detail: 'the Packs list stays visible under an open pack page' };
  const nestedScrollBoxes = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('.pack-page *')]
    .filter((element) => ['auto', 'scroll'].includes(getComputedStyle(element).overflowY) && element.scrollHeight > element.clientHeight)
    .map((element) => element.className));
  if (nestedScrollBoxes.length > 0) return { ok: false, detail: `the pack page scrolls inside itself at ${nestedScrollBoxes.join(', ')}` };
  if (layout === 'phone') await page.goBack();
  if (layout !== 'phone') await page.locator('.pack-page [data-action="back-to-packs"]').click();
  await page.locator('.packs-list').waitFor({ state: 'visible', timeout: 5000 });
  const focusedPackName = await page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.packName ?? null);
  if (focusedPackName !== packName) return { ok: false, detail: `going back from ${packName} put focus on ${focusedPackName}` };
  const scrollTopAfter = await readListScrollTop();
  if (Math.abs(scrollTopAfter - scrollTopBefore) > 1) return { ok: false, detail: `going back scrolled the Packs list from ${scrollTopBefore} to ${scrollTopAfter}` };
  return { ok: true, detail: `${layout} back returned from the ${packName} page to its card at the same scroll place` };
}

async function verifyInstallOffersTheNextStep(page: Page): Promise<PacksCheckResult> {
  const packName = 'night-shift';
  const pageAction = (action: string) => page.locator(`.pack-page [data-action="${action}"]`);
  const themeBefore = await page.evaluate(() => document.documentElement.dataset.theme ?? null);
  await page.locator(`.packs-card[data-pack-name="${packName}"]`).click();
  await pageAction('pack-install').click({ timeout: 10_000 });
  const themeTile = pageAction('pack-theme').first();
  await themeTile.waitFor({ state: 'visible', timeout: 10_000 });
  if (await pageAction('pack-approve').count() > 0) return { ok: false, detail: `${packName} still asks for approval after Install` };
  await themeTile.click();
  const themeAfter = await page.evaluate(() => document.documentElement.dataset.theme ?? null);
  const isMarked = await themeTile.getAttribute('aria-pressed');
  if (themeAfter === themeBefore || isMarked !== 'true') return { ok: false, detail: `picking a ${packName} theme left the dashboard on ${themeAfter}` };
  await pageAction('pack-remove').click();
  await pageAction('pack-install').waitFor({ state: 'visible', timeout: 10_000 });
  await pageAction('back-to-packs').click();
  return { ok: true, detail: `Install turned ${packName} on in one tap and its theme tile changed the dashboard` };
}

async function verifyPhoneLinkOpensPackPage(page: Page): Promise<PacksCheckResult> {
  const layout = await page.evaluate(() => document.documentElement.dataset.layout ?? 'desktop');
  if (layout !== 'phone') return { ok: true, detail: 'pack link check runs on the phone' };
  await page.evaluate(() => { history.replaceState(history.state, '', '#pack/not-installed'); });
  await page.reload();
  await page.locator('.pack-page [data-action="back-to-packs"]').click({ timeout: 10_000 });
  await page.locator('.packs-list').waitFor({ state: 'visible', timeout: 5000 });
  return { ok: true, detail: 'a pack link opened on a phone lands on the pack page' };
}

const OPEN_PROBE_PACK = 'probe-open-pack';
const OPEN_PROBE_ENTRY_PATH = '/probe-open-panel.html';
const OPEN_PROBE_LINK = 'https://example.com/probe-thread';
const OPEN_PROBE_PAGE = `<!doctype html><html><head></head><body>
<button id="link">Link</button><button id="script">Script</button><button id="session">Session</button><output id="project"></output>
<script>
const post = (message) => parent.postMessage({ v: 1, ...message }, '*');
let firstSession = null;
addEventListener('message', (event) => {
  if (event.data.topic !== 'sessions') return;
  firstSession = event.data.data.sessions.find((session) => session.project !== null) ?? null;
  document.getElementById('project').textContent = firstSession === null ? '' : firstSession.project;
});
post({ kind: 'subscribe', topics: ['sessions'] });
post({ kind: 'open', target: { url: '${OPEN_PROBE_LINK}?unclicked' } });
document.getElementById('link').onclick = () => post({ kind: 'open', target: { url: '${OPEN_PROBE_LINK}' } });
document.getElementById('script').onclick = () => post({ kind: 'open', target: { url: 'javascript:alert(1)' } });
document.getElementById('session').onclick = () => post({ kind: 'open', target: { sessionId: firstSession.id } });
</script></body></html>`;

async function showOpenProbePanel(page: Page): Promise<PacksStatus | null> {
  return page.evaluate(async ({ packsUrl, ingestUrl, seqUrl, packName, entryUrl }) => {
    const { packsSnapshot } = (await import(packsUrl)) as PacksCollectionModule;
    const { ingestControlMessage } = (await import(ingestUrl)) as IngestModule;
    const { currentSeq } = (await import(seqUrl)) as SeqModule;
    const currentStatus = packsSnapshot();
    const originalStatus = currentStatus ? (JSON.parse(JSON.stringify(currentStatus)) as PacksStatus) : null;
    const viewId = `pack:${packName}/main`;
    ingestControlMessage({
      type: 'packs-status', seq: currentSeq() + 1, packs: [], sources: [], themes: [], launchers: [], providers: [], warnings: [],
      panels: [{ viewId, id: 'main', pack: packName, label: 'Open probe', entryUrl, iconUrl: null, reads: ['sessions'], acts: [], isAttentionRaised: false }],
    } as ServerMessage);
    return originalStatus;
  }, { packsUrl: PACKS_COLLECTION_URL, ingestUrl: INGEST_MODULE_URL, seqUrl: SEQ_MODULE_URL, packName: OPEN_PROBE_PACK, entryUrl: OPEN_PROBE_ENTRY_PATH });
}

async function restorePacksStatus(page: Page, originalStatus: PacksStatus | null): Promise<void> {
  if (originalStatus === null) return;
  await page.evaluate(async ({ ingestUrl, seqUrl, status }) => {
    const { ingestControlMessage } = (await import(ingestUrl)) as IngestModule;
    const { currentSeq } = (await import(seqUrl)) as SeqModule;
    ingestControlMessage({ ...status, seq: currentSeq() + 1 } as ServerMessage);
    location.hash = '#packs';
  }, { ingestUrl: INGEST_MODULE_URL, seqUrl: SEQ_MODULE_URL, status: originalStatus });
}

async function openProbeTab(page: Page): Promise<void> {
  const viewId = `pack:${OPEN_PROBE_PACK}/main`;
  const isPhone = await page.evaluate(() => document.documentElement.dataset.layout === 'phone');
  if (isPhone) {
    await page.locator('button.phone-nav-item[aria-expanded]').click();
    await page.locator(`button.phone-nav-menu-item[data-screen="${viewId}"]`).click();
    return;
  }
  await page.locator('[role="tab"]', { hasText: 'Open probe' }).click();
}

async function verifyPanelOpensOnlyOnClick(page: Page): Promise<PacksCheckResult> {
  const openedUrls: string[] = [];
  const noteOpened = (opened: Page): void => {
    void opened.waitForURL((url) => url.href !== 'about:blank', { waitUntil: 'commit', timeout: 5000 }).catch(() => undefined).then(async () => {
      openedUrls.push(opened.url());
      await opened.close();
    });
  };
  const waitForOpened = async (count: number): Promise<void> => {
    const deadline = Date.now() + 5000;
    while (openedUrls.length < count && Date.now() < deadline) await page.waitForTimeout(50);
  };
  await page.route(`**${OPEN_PROBE_ENTRY_PATH}`, (route) => route.fulfill({ contentType: 'text/html', body: OPEN_PROBE_PAGE }));
  await page.context().route('https://example.com/**', (route) => route.fulfill({ contentType: 'text/html', body: 'opened' }));
  page.context().on('page', noteOpened);
  const originalStatus = await showOpenProbePanel(page);
  try {
    await openProbeTab(page);
    const panel = page.frameLocator('iframe.pack-panel-frame[title="Open probe"]');
    await panel.locator('#link').waitFor({ state: 'visible', timeout: 5000 });
    await page.waitForTimeout(500);
    if (openedUrls.length > 0) return { ok: false, detail: `a pack panel opened ${openedUrls.join(', ')} with no click inside it` };
    await panel.locator('#script').click();
    await page.waitForTimeout(300);
    if (openedUrls.length > 0) return { ok: false, detail: `a pack panel opened ${openedUrls.join(', ')} from a javascript: link` };
    await panel.locator('#link').click();
    await waitForOpened(1);
    if (openedUrls.join() !== OPEN_PROBE_LINK) return { ok: false, detail: `a click in a pack panel opened "${openedUrls.join(', ')}" instead of ${OPEN_PROBE_LINK}` };
    const project = await panel.locator('#project').textContent();
    if (!project) return { ok: false, detail: 'the sessions topic named no session with a project folder' };
    await panel.locator('#session').click();
    await page.locator('iframe.pack-panel-frame[title="Open probe"]').waitFor({ state: 'hidden', timeout: 5000 });
    return { ok: true, detail: `a pack panel opened a web link and a session of ${project} only on a click` };
  } finally {
    page.context().off('page', noteOpened);
    await page.unroute(`**${OPEN_PROBE_ENTRY_PATH}`);
    await page.context().unroute('https://example.com/**');
    await restorePacksStatus(page, originalStatus);
  }
}

export async function verifyPacks(page: Page): Promise<PacksCheckResult> {
  const linkCheck = await verifyPhoneLinkOpensPackPage(page);
  const openError = await openPacksView(page);
  if (openError) return { ok: false, detail: openError };
  const flowCheck = await verifyPackFlows(page);
  if (!flowCheck.ok) return flowCheck;
  const returnCheck = await verifyPageReturnsToItsCard(page);
  if (!returnCheck.ok) return returnCheck;
  const installCheck = await verifyInstallOffersTheNextStep(page);
  if (!installCheck.ok) return installCheck;
  const detailCheck = await verifyDetailKeepsInputAcrossPacksChange(page);
  if (!detailCheck.ok) return detailCheck;
  const catalogCheck = await verifyCatalogKeepsInputAcrossPacksChange(page);
  if (!catalogCheck.ok) return catalogCheck;
  const panelCheck = await verifyPanelNoticeKeepsFrame(page);
  if (!panelCheck.ok) return panelCheck;
  const openCheck = await verifyPanelOpensOnlyOnClick(page);
  if (!openCheck.ok) return openCheck;
  return { ok: true, detail: `${linkCheck.detail}; ${flowCheck.detail}; ${returnCheck.detail}; ${installCheck.detail}; ${detailCheck.detail}; ${catalogCheck.detail}; ${panelCheck.detail}; ${openCheck.detail}` };
}

async function verifyPackFlows(page: Page): Promise<PacksCheckResult> {
  return page.evaluate(
    async ({
      packsUrl,
      ingestUrl,
      seqUrl,
      actionStatusUrl,
    }: {
      packsUrl: string;
      ingestUrl: string;
      seqUrl: string;
      actionStatusUrl: string;
    }) => {
      const packsMod = (await import(packsUrl)) as Partial<PacksCollectionModule>;
      const ingestMod = (await import(ingestUrl)) as Partial<IngestModule>;
      const seqMod = (await import(seqUrl)) as Partial<SeqModule>;
      const actionStatusMod = (await import(actionStatusUrl)) as Partial<ActionStatusModule>;

      if (
        typeof packsMod.packsSnapshot !== 'function'
        || typeof ingestMod.ingestControlMessage !== 'function'
        || typeof seqMod.currentSeq !== 'function'
        || typeof actionStatusMod.clearHeaderError !== 'function'
      ) {
        return { ok: false, detail: 'packs state modules are missing expected exports' };
      }

      const currentStatus = packsMod.packsSnapshot();
      const originalStatus = currentStatus
        ? (JSON.parse(JSON.stringify(currentStatus)) as PacksStatus)
        : null;

      const waitForCondition = async (
        predicate: () => boolean,
        timeoutMs: number,
        description: string,
      ): Promise<string | null> => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (predicate()) return null;
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        return `timed out waiting for ${description}`;
      };

      const findInstalledCardByName = (packName: string): HTMLElement | null => {
        const cards = document.querySelectorAll<HTMLElement>('.packs-card[data-pack-state]');
        for (const card of cards) {
          if (card.querySelector('.packs-card-name')?.textContent?.startsWith(packName)) return card;
        }
        return null;
      };

      const originalSend = WebSocket.prototype.send;
      try {
        const baseSeq = seqMod.currentSeq();
        const seededStatus: PacksStatus & { seq: number } = {
          type: 'packs-status',
          seq: baseSeq + 1,
          packs: [
            {
              name: 'probe-pending-pack',
              version: 1,
              description: 'Pending pack for harness verification',
              dir: '/tmp/probe-pending-pack',
              state: 'pending',
              fingerprint: 'fp-probe-pending-nonexistent',
              files: ['pack.json'],
              needs: [],
              missingRequires: [],
              prFlows: null,
              themes: [],
              previewDataUrl: null,
              panels: [],
              launchers: [],
              sessions: null,
              statusUrls: [],
              agent: null,
              mcpServers: [],
              hooks: [],
              settings: [],
              jobs: [],
              community: null,
              engine: null, workers: [],
              errors: [],
              isPlacedByHand: true,
            },
            {
              name: 'probe-source-pack',
              version: 1,
              description: 'Source-installed pack for harness verification',
              dir: '/tmp/probe-source-pack',
              state: 'approved',
              fingerprint: 'fp-probe-source-approved',
              files: ['pack.json'],
              needs: [],
              missingRequires: [],
              prFlows: null,
              themes: [],
              previewDataUrl: null,
              panels: [],
              launchers: [],
              sessions: null,
              statusUrls: [],
              agent: null,
              mcpServers: [],
              hooks: [],
              settings: [],
              jobs: [],
              community: null,
              engine: null, workers: [],
              errors: [],
              isPlacedByHand: false,
            },
          ],
          sources: [
            {
              url: 'https://github.com/example/probe-packs',
              slug: 'probe-source-nonexistent',
              dir: '/tmp/probe-source',
              isBuiltIn: false,
              packs: [
                {
                  name: 'probe-source-pack',
                  dir: '/tmp/probe-source/probe-source-pack',
                  isEnabled: true,
                  version: 1,
                  description: 'Source-installed pack for harness verification',
                  kinds: ['Panel'],
                  iconDataUrl: null,
                  fingerprint: null,
                  themeSwatches: [],
                  previewDataUrl: null,
                },
              ],
              error: null,
            },
          ],
          themes: [],
          panels: [],
          launchers: [],
          providers: [],
          warnings: [],
        };

        const pendingRow = seededStatus.packs.find((pack) => pack.name === 'probe-pending-pack');
        WebSocket.prototype.send = function sendWithProbeDetails(this: WebSocket, outgoingMessage: Parameters<WebSocket['send']>[0]): void {
          const outgoingFrame = typeof outgoingMessage === 'string' ? (JSON.parse(outgoingMessage) as { type?: unknown; pack?: unknown; requestId?: unknown }) : null;
          if (outgoingFrame?.type !== 'pack-details-get' || outgoingFrame.pack !== pendingRow?.name) {
            originalSend.call(this, outgoingMessage);
            return;
          }
          const detailsReply = { type: 'pack-details-result', requestId: outgoingFrame.requestId, ok: true, row: pendingRow, readme: null };
          setTimeout(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(detailsReply) })), 0);
        };

        const route = ingestMod.ingestControlMessage(seededStatus as ServerMessage);
        if (route !== 'collection') {
          return { ok: false, detail: `expected packs-status route "collection", got ${route}` };
        }

        const pendingCardError = await waitForCondition(
          () => findInstalledCardByName('probe-pending-pack')?.dataset.packState === 'pending',
          2000,
          'probe-pending-pack card in pending state',
        );
        if (pendingCardError) return { ok: false, detail: pendingCardError };

        const approveButtonSelector = '.pack-page button[data-action="pack-approve"]';
        findInstalledCardByName('probe-pending-pack')?.click();
        const approveButtonError = await waitForCondition(
          () => document.querySelector<HTMLButtonElement>(approveButtonSelector)?.disabled === false,
          2000,
          'Approve button on the probe-pending-pack page',
        );
        if (approveButtonError) return { ok: false, detail: approveButtonError };
        const approveButton = document.querySelector<HTMLButtonElement>(approveButtonSelector);
        if (!approveButton) return { ok: false, detail: 'Approve button missing on the probe-pending-pack page' };

        const isErrorOnPageOnly = () => {
          const pageError = document.querySelector('.pack-page-status-text')?.textContent ?? '';
          return pageError.trim() !== '' && document.getElementById('header-error-notice')?.hidden !== false;
        };

        let sawOptimisticApproved = false;
        const approveObserver = new MutationObserver(() => {
          if (findInstalledCardByName('probe-pending-pack')?.dataset.packState === 'approved') {
            sawOptimisticApproved = true;
          }
        });
        const packsBody = document.querySelector('.packs-body');
        if (packsBody) approveObserver.observe(packsBody, { childList: true, subtree: true, attributes: true });

        approveButton.click();
        if (findInstalledCardByName('probe-pending-pack')?.dataset.packState === 'approved') {
          sawOptimisticApproved = true;
        }

        const approveRollbackError = await waitForCondition(
          () => {
            const card = findInstalledCardByName('probe-pending-pack');
            return card?.dataset.packState === 'pending' && isErrorOnPageOnly();
          },
          5000,
          'pack-approve rollback to pending with the error on the page and no header notice over it',
        );
        approveObserver.disconnect();
        if (!sawOptimisticApproved) {
          return { ok: false, detail: 'pack-approve did not optimistically mark probe-pending-pack as approved' };
        }
        if (approveRollbackError) return { ok: false, detail: approveRollbackError };

        document.querySelector<HTMLElement>('.pack-page [data-action="back-to-packs"]')?.click();

        const removeButtonSelector = '.pack-page button[data-action="pack-remove"]';
        findInstalledCardByName('probe-source-pack')?.click();
        const removeButtonError = await waitForCondition(
          () => document.querySelector(removeButtonSelector) !== null,
          2000,
          'Remove button on the probe-source-pack page',
        );
        if (removeButtonError) return { ok: false, detail: removeButtonError };
        const removeSourceButton = document.querySelector<HTMLButtonElement>(removeButtonSelector);
        if (!removeSourceButton) return { ok: false, detail: 'Remove button missing on the probe-source-pack page' };

        let sawOptimisticRemoved = false;
        const removeObserver = new MutationObserver(() => {
          if (findInstalledCardByName('probe-source-pack') === null) {
            sawOptimisticRemoved = true;
          }
        });
        if (packsBody) removeObserver.observe(packsBody, { childList: true, subtree: true });

        removeSourceButton.click();
        if (findInstalledCardByName('probe-source-pack') === null) {
          sawOptimisticRemoved = true;
        }

        const removeRollbackError = await waitForCondition(
          () => {
            const card = findInstalledCardByName('probe-source-pack');
            return card !== null && isErrorOnPageOnly();
          },
          5000,
          'pack-source-enable(false) rollback restoring probe-source-pack with the error on the page and no header notice over it',
        );
        removeObserver.disconnect();
        if (!sawOptimisticRemoved) {
          return { ok: false, detail: 'pack-source-enable(false) did not optimistically remove probe-source-pack' };
        }
        if (removeRollbackError) return { ok: false, detail: removeRollbackError };

        return {
          ok: true,
          detail: 'packs collection ingest, optimistic approve + rollback, and optimistic remove + rollback verified',
        };
      } catch (caughtError) {
        const message = caughtError instanceof Error
          ? `${caughtError.name}: ${caughtError.message}`
          : String(caughtError);
        return { ok: false, detail: `uncaught error: ${message}` };
      } finally {
        WebSocket.prototype.send = originalSend;
        document.querySelector<HTMLElement>('.pack-page [data-action="back-to-packs"]')?.click();
        actionStatusMod.clearHeaderError('Approve pack');
        actionStatusMod.clearHeaderError('Remove pack folder');
        actionStatusMod.clearHeaderError('Remove pack source');
        actionStatusMod.clearHeaderError('Packs');
        if (originalStatus) {
          ingestMod.ingestControlMessage({
            ...originalStatus,
            seq: seqMod.currentSeq() + 1,
          } as ServerMessage);
        }
      }
    },
    {
      packsUrl: PACKS_COLLECTION_URL,
      ingestUrl: INGEST_MODULE_URL,
      seqUrl: SEQ_MODULE_URL,
      actionStatusUrl: ACTION_STATUS_MODULE_URL,
    },
  );
}
