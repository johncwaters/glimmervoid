import { wireColumnResizer } from '../column-resizer.ts';
import { getRailWidth, setRailWidth } from '../ui-prefs.ts';

const RAIL_BOUNDS = { minPx: 280, maxPx: 480 };
const RAIL_KEY_STEP_PX = 16;

export function wireRailResizer(resizer: HTMLElement | null, railColumn: HTMLElement | null, widthHost: HTMLElement | null) {
  if (!resizer || !railColumn || !widthHost) return;
  wireColumnResizer({
    resizer,
    column: railColumn,
    widthHost,
    widthProperty: '--rail-width',
    bounds: RAIL_BOUNDS,
    keyStepPx: RAIL_KEY_STEP_PX,
    getStoredWidth: getRailWidth,
    setStoredWidth: setRailWidth,
  });
}
