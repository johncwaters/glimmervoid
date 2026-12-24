import { Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { encodeQrCode } from '#shared/qr-code-core.ts';

const QUIET_ZONE_MODULES = 4;

function qrPathOf(text: string): { pathData: string; sideModules: number } | null {
  const modules = encodeQrCode(text);
  if (modules === null) return null;
  const darkCells = modules.flatMap((rowCells, row) => rowCells.flatMap((isDark, column) => (isDark ? [`M${column + QUIET_ZONE_MODULES} ${row + QUIET_ZONE_MODULES}h1v1h-1z`] : [])));
  return { pathData: darkCells.join(''), sideModules: modules.length + QUIET_ZONE_MODULES * 2 };
}

export function QrCode(props: { text: string; label: string }): JSX.Element {
  return (
    <Show when={qrPathOf(props.text)} fallback={<p class="text-meta">Too long for a QR code. Copy the link.</p>}>
      {(qr) => (
        <svg class="ui-qr" viewBox={`0 0 ${qr().sideModules} ${qr().sideModules}`} role="img" aria-label={props.label} shape-rendering="crispEdges">
          <rect width={qr().sideModules} height={qr().sideModules} fill="#fff" />
          <path d={qr().pathData} fill="#000" />
        </svg>
      )}
    </Show>
  );
}
