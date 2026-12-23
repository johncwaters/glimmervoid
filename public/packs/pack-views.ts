import './pack-views.css';
import type { PacksStatus } from '#shared/contracts/control/pack-messages.ts';
import { createSandboxedFrame } from '../SandboxedFrame.tsx';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { PANEL_HELLO_TIMEOUT_MS, bridgePackFrame } from './pack-bridge-host.ts';
import type { ViewModule } from '../view-registry-core.ts';
import { packsSnapshot, watchPacksCollection } from '../state/collections/packs.ts';
import { mountPackPanel } from './PackPanel.tsx';
import type { PackPanelFrame } from './PackPanel.tsx';
import { serverUrl } from '../server-url.ts';

export type PackPanelView = PacksStatus['panels'][number];

type PanelGrant = Pick<PackPanelView, 'id' | 'pack' | 'reads' | 'acts'>;
type ShownPanelFrame = ReturnType<typeof createSyncedSignal<PackPanelFrame>>;

const BLANK_FRAME_URL = 'about:blank';
const NO_GRANT: PanelGrant = { id: '', pack: '', reads: [], acts: [] };
const shownFrameByViewId = new Map<string, ShownPanelFrame>();
let openPackView: (viewId: string) => void = () => {};
const panelByViewId = new Map<string, PackPanelView>();

export function packPanelModule(panel: PackPanelView): ViewModule<HTMLElement> {
  panelByViewId.set(panel.viewId, panel);
  return {
    mount(panelElement) {
      const shownPanel = panelByViewId.get(panel.viewId);
      const grant = shownPanel ?? NO_GRANT;
      const frame = panelFrame(shownPanel?.entryUrl ?? BLANK_FRAME_URL, panel.label);
      const shownFrame = createSyncedSignal<PackPanelFrame>({ frame, silentNoticeText: null });
      shownFrameByViewId.set(panel.viewId, shownFrame);
      bridgeShownFrame(panel.viewId, shownFrame, frame, panel.label, grant);
      mountPackPanel(panelElement, shownFrame.read);
    },
  };
}

function silentPanelNoticeText(label: string, grant: PanelGrant): string {
  return `${label} has not connected ${PANEL_HELLO_TIMEOUT_MS / 1000} s after opening. A script error or a file the browser could not load can stop it; the Glimmervoid server log has a line for it, under pack: ${grant.pack}/${grant.id}.`;
}

function panelFrame(url: string, label: string): HTMLIFrameElement {
  return createSandboxedFrame({ source: { kind: 'url', url }, className: 'pack-panel-frame', title: label, allowsScripts: true });
}

function bridgeShownFrame(viewId: string, shownFrame: ShownPanelFrame, frame: HTMLIFrameElement, label: string, grant: PanelGrant): void {
  bridgePackFrame(viewId, frame, grant, (isSilent) => {
    if (shownFrame.peek().frame !== frame) return;
    shownFrame.update({ frame, silentNoticeText: isSilent ? silentPanelNoticeText(label, grant) : null });
  });
}

function pointFrameAt(viewId: string, url: string, label: string, grant: PanelGrant): void {
  const shownFrame = shownFrameByViewId.get(viewId);
  if (!shownFrame || shownFrame.peek().frame.getAttribute('src') === serverUrl(url)) return;
  const frame = panelFrame(url, label);
  shownFrame.update({ frame, silentNoticeText: null });
  bridgeShownFrame(viewId, shownFrame, frame, label, grant);
}

export function showPackPanel(panel: PackPanelView): void {
  panelByViewId.set(panel.viewId, panel);
  pointFrameAt(panel.viewId, panel.entryUrl, panel.label, panel);
}

export function retirePackPanel(viewId: string): void {
  panelByViewId.delete(viewId);
  pointFrameAt(viewId, BLANK_FRAME_URL, shownFrameByViewId.get(viewId)?.peek().frame.title ?? '', NO_GRANT);
}

export function onPackPanelsChange(listener: (panels: readonly PackPanelView[]) => void): void {
  const notify = () => listener(packsSnapshot()?.panels ?? []);
  watchPacksCollection(notify);
  notify();
}

export function setPackViewOpener(opener: (viewId: string) => void): void {
  openPackView = opener;
}

export function openFirstPackPanel(packName: string): void {
  const panel = packsSnapshot()?.panels.find((candidate) => candidate.pack === packName);
  if (panel) openPackView(panel.viewId);
}
