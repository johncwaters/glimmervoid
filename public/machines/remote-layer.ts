import { openModals, syncModalInert } from '../ui/modal-state.ts';
import type { RemoteLayer } from './RemoteNoticePanel.tsx';

export interface PickerBox {
  widthPx: number;
  heightPx: number;
}

let pageSlot: HTMLElement | null = null;
let placedLayer: HTMLElement | null = null;
let slotObserver: ResizeObserver | null = null;

function followPageSlot(): void {
  if (!pageSlot || !placedLayer) return;
  const slotBox = pageSlot.getBoundingClientRect();
  if (slotBox.width === 0 || slotBox.height === 0) return;
  const layerBox = placedLayer.getBoundingClientRect();
  placedLayer.style.setProperty('--page-left', `${slotBox.left - layerBox.left}px`);
  placedLayer.style.setProperty('--page-top', `${slotBox.top - layerBox.top}px`);
  placedLayer.style.setProperty('--page-width', `${slotBox.width}px`);
  placedLayer.style.setProperty('--page-height', `${slotBox.height}px`);
}

function layerHost(): HTMLElement {
  return document.querySelector<HTMLElement>('html[data-layout="phone"] .phone-shell') ?? document.body;
}

export function placeRemoteLayer({ layer }: RemoteLayer): void {
  const host = layerHost();
  if (layer.parentElement !== host) host.append(layer);
  placedLayer = layer;
  followPageSlot();
}

export function setPageSlot(slot: HTMLElement): void {
  if (slot === pageSlot) return;
  slotObserver ??= new ResizeObserver(followPageSlot);
  slotObserver.disconnect();
  slotObserver.observe(slot);
  pageSlot = slot;
}

function siblingsInShell(layer: HTMLElement): HTMLElement[] {
  if (!layer.parentElement || layer.parentElement === document.body) return [];
  return [...layer.parentElement.children].filter((child): child is HTMLElement => child instanceof HTMLElement && child !== layer);
}

export function openPickerLayer({ layer }: RemoteLayer, { widthPx, heightPx }: PickerBox): void {
  layer.style.setProperty('--picker-width', `${widthPx}px`);
  layer.style.setProperty('--picker-height', `${heightPx}px`);
  layer.toggleAttribute('data-picking', true);
  openModals.push({ overlay: layer, dialog: layer });
  for (const sibling of siblingsInShell(layer)) sibling.inert = true;
  syncModalInert();
}

export function closePickerLayer({ layer }: RemoteLayer): void {
  const modalIndex = openModals.findIndex(({ overlay }) => overlay === layer);
  if (modalIndex >= 0) openModals.splice(modalIndex, 1);
  layer.toggleAttribute('data-picking', false);
  for (const sibling of siblingsInShell(layer)) sibling.inert = false;
  syncModalInert();
}

export function isLayerCovered({ layer }: RemoteLayer): boolean {
  return openModals.some((modal, index) => index === openModals.length - 1 && modal.overlay !== layer);
}
