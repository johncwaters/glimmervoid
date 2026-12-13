import type { PrimaryView } from '../view-registry-core.ts';

type DesktopView<PanelElement> = Pick<PrimaryView<PanelElement>, 'view' | 'label' | 'iconPath' | 'el' | 'placement'>;

export interface PhonePanel<PanelElement> {
  id: string;
  label: string;
  iconPath: string;
  iconUrl: string | null;
  isNavScreen: boolean;
  el: PanelElement;
}

export function phonePanelsFromDesktopViews<PanelElement>(desktopViews: readonly DesktopView<PanelElement>[]): PhonePanel<PanelElement>[] {
  return desktopViews
    .filter((desktopView) => desktopView.placement.phone !== 'own-screen')
    .map((desktopView) => ({
      id: desktopView.view,
      label: desktopView.label.trim(),
      iconPath: desktopView.iconPath,
      iconUrl: null,
      isNavScreen: desktopView.placement.phone === 'key',
      el: desktopView.el,
    }));
}
