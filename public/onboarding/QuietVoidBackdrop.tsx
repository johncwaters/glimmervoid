import { mountIsland } from '../ui/island.ts';
import { QUIET_VOID_HEIGHT, QUIET_VOID_WIDTH, buildQuietVoidScene } from './quiet-void-core.ts';

export function createQuietVoidBackdrop(): HTMLElement {
  const scene = buildQuietVoidScene();
  const host = (<div class="quiet-void" />) as HTMLElement;
  mountIsland(host, () => (
    <svg aria-hidden="true" viewBox={`0 0 ${QUIET_VOID_WIDTH} ${QUIET_VOID_HEIGHT}`} preserveAspectRatio="xMidYMid slice">
      {scene.paths.map((path) => <path d={path.d} class={path.className} />)}
      {scene.rects.map((rect) => <rect x={rect.x} y={rect.y} width={rect.size} height={rect.size} class={rect.className} fill-opacity={rect.fillOpacity} />)}
    </svg>
  ));
  return host;
}
