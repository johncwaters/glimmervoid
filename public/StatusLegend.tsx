import { For } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { stateChip } from './dom-helpers.ts';
import { PrStatusIcon } from './github/PrStatusIcon.tsx';
import { PR_STATUS_LEGEND } from './github/pr-status-icon-core.ts';
import type { PrStatusIcon as PrStatusIconName } from './github/pr-status-icon-core.ts';
import { paintStatusIcon } from './status-icon.ts';
import { STATUS_LEGEND } from './status-legend-core.ts';

const PR_STATUS_ICONS = Object.keys(PR_STATUS_LEGEND) as PrStatusIconName[];

export function StatusLegend(): JSX.Element {
  return (
    <>
      <section class="status-legend">
        <h2 class="status-legend-title">Status colors</h2>
        <dl class="status-legend-rows">
          <For each={STATUS_LEGEND}>
            {(entry) => {
              const chip = stateChip(entry.state, entry.awaitingBackgroundTasks);
              return (
                <div
                  class="status-legend-row"
                  data-state={entry.state}
                  data-prompt=""
                  data-monitoring={chip.isMonitoring ? '' : undefined}
                >
                  <dt class="status-legend-badge">
                    <span
                      class="status-legend-glyph"
                      aria-hidden="true"
                      ref={(element) => { paintStatusIcon(element, chip.icon); }}
                    />
                    <span class="status-legend-name">{chip.label}</span>
                  </dt>
                  <dd class="status-legend-meaning">{entry.meaning}</dd>
                </div>
              );
            }}
          </For>
        </dl>
      </section>
      <section class="status-legend">
        <h2 class="status-legend-title">Pull request icons</h2>
        <dl class="status-legend-rows">
          <For each={PR_STATUS_ICONS}>
            {(icon) => (
              <div class="status-legend-row">
                <dt class="status-legend-badge">
                  <PrStatusIcon icon={icon} />
                  <span class="status-legend-name">{PR_STATUS_LEGEND[icon].label}</span>
                </dt>
                <dd class="status-legend-meaning">{PR_STATUS_LEGEND[icon].meaning}</dd>
              </div>
            )}
          </For>
        </dl>
      </section>
    </>
  );
}
