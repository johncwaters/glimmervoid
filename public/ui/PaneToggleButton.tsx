import type { JSX } from '@solidjs/web';
import { Button } from './Button.tsx';
import { createLineIcon, PANE_TOGGLE_ICON_PATHS } from '../svg-dom.ts';

type PaneSide = 'left' | 'right';

interface PaneToggleButtonProps {
  label: string;
  action: string;
  paneSide: PaneSide;
  isCollapsed?: boolean;
  hidden?: boolean;
  class?: string;
  onClick: () => void;
}

export function PaneToggleButton(props: PaneToggleButtonProps): JSX.Element {
  const iconPaths = PANE_TOGGLE_ICON_PATHS[props.paneSide];
  const collapseIcon = createLineIcon(iconPaths.collapse, '1.5');
  const expandIcon = createLineIcon(iconPaths.expand, '1.5');
  return (
    <Button
      variant="icon"
      size="small"
      label={props.label}
      icon={props.isCollapsed ? expandIcon : collapseIcon}
      action={props.action}
      class={props.class ? `pane-toggle ${props.class}` : 'pane-toggle'}
      hidden={props.hidden}
      ariaExpanded={props.isCollapsed === undefined ? undefined : props.isCollapsed ? 'false' : 'true'}
      onClick={() => props.onClick()}
    />
  );
}
