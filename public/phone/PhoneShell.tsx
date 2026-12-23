import { For } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { pickStrongestAttention } from '../attention-core.ts';
import { CassetteKeys } from '../cassette-keys/CassetteKeys.tsx';
import type { CassetteKey } from '../cassette-keys/CassetteKeys.tsx';
import { viewAttentionState } from '../view-registry-core.ts';
import type { PhoneKey } from './phone-panels-core.ts';
import { mountIsland } from '../ui/island.ts';
import type { createSyncedSignal } from '../ui/store-signal.ts';

type DotAttention = string | boolean;

type PhoneShellView = {
  screenId: string | null;
  isWholeDashboardOpen: boolean;
  attentionById: Readonly<Record<string, DotAttention>>;
  unavailableIds: readonly string[];
  chosenKeys: readonly PhoneKey[];
  isFocusDotShown: boolean;
  panels: readonly PhoneKey[];
};

type PhoneNavButton = { id: string; label: string; iconPath: string; hasFocusDot: boolean };

type PhoneShellScreen = { id: string; label: string; content: 'page' | 'panel' | HTMLElement };

type PhoneShellProps = {
  state: ReturnType<typeof createSyncedSignal<PhoneShellView>>;
  screens: readonly PhoneShellScreen[];
  navButtons: readonly PhoneNavButton[];
  moreScreenId: string;
  rootScreenOf: (screenId: string) => string;
  onShowScreen: (screenId: string) => void;
};

type PhoneShellSlots = {
  shell: HTMLDivElement;
  noticeSlot: HTMLElement;
  mountById: Map<string, HTMLElement>;
  barSlotById: Map<string, HTMLElement>;
};

function PhoneShell(props: PhoneShellProps & { slots: Partial<PhoneShellSlots> & Pick<PhoneShellSlots, 'mountById' | 'barSlotById'> }): JSX.Element {
  const view = () => props.state.read();
  const isUnavailable = (screenId: string) => view().unavailableIds.includes(screenId);
  const isKeyed = (screenId: string) => view().chosenKeys.some((key) => key.id === screenId);
  const navPanels = () => [...view().chosenKeys, ...view().panels.filter((panel) => panel.id === props.moreScreenId)];
  const morePanels = () => view().panels.filter((panel) => panel.id !== props.moreScreenId && !isKeyed(panel.id));
  const latchedKeyId = () => {
    const screenId = view().screenId;
    if (screenId === null) return null;
    if (morePanels().some((panel) => panel.id === screenId)) return props.moreScreenId;
    return props.rootScreenOf(screenId);
  };
  const attentionOf = (screenId: string): DotAttention => (isUnavailable(screenId) ? false : view().attentionById[screenId] || false);
  const panelAttention = (screenId: string): DotAttention => (screenId === props.moreScreenId ? pickStrongestAttention(morePanels().map((panel) => attentionOf(panel.id))) : attentionOf(screenId));
  const keys = (): CassetteKey[] => [
    ...props.navButtons.map(({ id, label, iconPath, hasFocusDot }) => ({ id, label, iconPath, iconUrl: null, attention: viewAttentionState(hasFocusDot && view().isFocusDotShown) })),
    ...navPanels().map(({ id, label, iconPath, iconUrl }) => ({ id, label, iconPath, iconUrl, attention: viewAttentionState(panelAttention(id)) })),
  ];
  const screenContent = (screen: PhoneShellScreen): JSX.Element => {
    if (screen.content instanceof HTMLElement) return screen.content;
    if (screen.content === 'panel') return <div ref={(element) => { props.slots.mountById.set(screen.id, element); }} class={`phone-panel phone-${screen.id}`} />;
    return (
      <div class="phone-page-screen">
        <div ref={(element) => { props.slots.barSlotById.set(screen.id, element); }} class="phone-page-bar-slot" />
        <div ref={(element) => { props.slots.mountById.set(screen.id, element); }} class={`phone-page phone-page-${screen.id}`} />
      </div>
    );
  };
  const PhoneScreenSection = (sectionProps: { screen: PhoneShellScreen }): JSX.Element => (
    <section class="phone-screen" data-screen={sectionProps.screen.id} aria-label={sectionProps.screen.label} hidden={view().screenId !== sectionProps.screen.id || isUnavailable(sectionProps.screen.id)}>
      {screenContent(sectionProps.screen)}
    </section>
  );
  return (
    <>
      <div ref={(element) => { props.slots.noticeSlot = element; }} class="phone-notice-slot" />
      <div class="phone-screens">
        <For each={props.screens}>
          {(screen) => <PhoneScreenSection screen={screen} />}
        </For>
        <For each={view().panels}>
          {(panel) => <PhoneScreenSection screen={{ id: panel.id, label: panel.label, content: 'panel' }} />}
        </For>
      </div>
      <div class="phone-keys" data-yields-to-frame={view().isWholeDashboardOpen ? '' : undefined}>
        <CassetteKeys label="Screens" idPrefix="phone-key" keys={keys()} latchedId={latchedKeyId()} onPress={(screenId) => props.onShowScreen(screenId)} />
      </div>
    </>
  );
}

export function mountPhoneShellView(props: PhoneShellProps): PhoneShellSlots {
  const shell = (<div id="phone-shell" class="phone-shell" />) as HTMLDivElement;
  const slots: Partial<PhoneShellSlots> & Pick<PhoneShellSlots, 'mountById' | 'barSlotById'> = { shell, mountById: new Map(), barSlotById: new Map() };
  mountIsland(shell, () => <PhoneShell {...props} slots={slots} />, { lifecycleHost: document.documentElement });
  return slots as PhoneShellSlots;
}

export type { PhoneShellScreen, PhoneShellView };
