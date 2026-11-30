import '../helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFrozenPathPrefixesByFeature } from '../helpers/frozen-paths.ts';
import { RATCHET_BUCKETS, bucketOfPath } from '../helpers/ratchet-buckets.ts';
import type { Buckets } from '../helpers/ratchet-buckets.ts';
import { collectImperativeCounts, countImperativeCalls } from '../../scripts/ui-imperative-inventory.ts';
import type { ImperativeCallCounts, ImperativeCountsByPath } from '../../scripts/ui-imperative-inventory.ts';

const RECORDED_IMPERATIVE_COUNTS: Buckets<ImperativeCountsByPath> = {
  pending: {
    'public/action-status.ts': { el: 4, addEventListener: 0 },
    'public/attention-banner.ts': { el: 12, addEventListener: 4 },
    'public/board-session/AgentCard.tsx': { el: 0, addEventListener: 5 },
    'public/board-session/Dock.tsx': { el: 0, addEventListener: 3 },
    'public/board-session/ask-card.ts': { el: 6, addEventListener: 4 },
    'public/board-session/board-session-view.ts': { el: 9, addEventListener: 6 },
    'public/board-session/presence-layer.ts': { el: 5, addEventListener: 2 },
    'public/board-session/studio-diff-panel.ts': { el: 11, addEventListener: 2 },
    'public/board-session/studio-guide.ts': { el: 8, addEventListener: 0 },
    'public/boot/banners.ts': { el: 2, addEventListener: 2 },
    'public/boot/client-errors.ts': { el: 0, addEventListener: 2 },
    'public/boot/connection-screen.ts': { el: 0, addEventListener: 2 },
    'public/boot/hash-routes.ts': { el: 0, addEventListener: 2 },
    'public/boot/shortcuts-dispatch.ts': { el: 0, addEventListener: 1 },
    'public/boot/view-registry.ts': { el: 1, addEventListener: 1 },
    'public/boot/view-tabs.ts': { el: 0, addEventListener: 1 },
    'public/boot/viewer-focus.ts': { el: 0, addEventListener: 5 },
    'public/chart-readout.ts': { el: 1, addEventListener: 2 },
    'public/chat/ModelPicker.tsx': { el: 0, addEventListener: 2 },
    'public/chat/chat-activity.ts': { el: 4, addEventListener: 0 },
    'public/chat/chat-cards.ts': { el: 58, addEventListener: 5 },
    'public/chat/chat-link-popup.ts': { el: 0, addEventListener: 4 },
    'public/chat/chat-page.ts': { el: 2, addEventListener: 11 },
    'public/chat/chat-parts.ts': { el: 84, addEventListener: 5 },
    'public/chat/chat-session-state.ts': { el: 0, addEventListener: 1 },
    'public/chat/chat-view.ts': { el: 19, addEventListener: 9 },
    'public/chat/chat-waits.ts': { el: 1, addEventListener: 0 },
    'public/chat/done-panel.ts': { el: 12, addEventListener: 1 },
    'public/column-resizer.ts': { el: 0, addEventListener: 6 },
    'public/connection-supervisor.ts': { el: 0, addEventListener: 8 },
    'public/control-ws.ts': { el: 0, addEventListener: 3 },
    'public/dialogs.ts': { el: 14, addEventListener: 12 },
    'public/dom-helpers.ts': { el: 16, addEventListener: 1 },
    'public/external-link.ts': { el: 0, addEventListener: 2 },
    'public/focus-view/focus-view.ts': { el: 8, addEventListener: 20 },
    'public/focus-view/pane-layout.ts': { el: 3, addEventListener: 5 },
    'public/focus-view/pane-window.ts': { el: 5, addEventListener: 5 },
    'public/focus-view/roster-group-header.ts': { el: 4, addEventListener: 1 },
    'public/github/lane-read-token-step.ts': { el: 6, addEventListener: 2 },
    'public/github/my-prs-panel.ts': { el: 96, addEventListener: 7 },
    'public/github/session-pr-chips.ts': { el: 3, addEventListener: 1 },
    'public/health-monitor.ts': { el: 6, addEventListener: 1 },
    'public/hooks-panel.ts': { el: 44, addEventListener: 3 },
    'public/host-ready/host-ready-rows.ts': { el: 9, addEventListener: 0 },
    'public/mute-button.ts': { el: 0, addEventListener: 1 },
    'public/notifications.ts': { el: 2, addEventListener: 2 },
    'public/onboarding/first-run-checklist.ts': { el: 28, addEventListener: 10 },
    'public/onboarding/repo-roots-adder.ts': { el: 27, addEventListener: 13 },
    'public/onboarding/setup-step.ts': { el: 9, addEventListener: 0 },
    'public/packs/pack-approval-content.ts': { el: 34, addEventListener: 0 },
    'public/packs/pack-bridge-host.ts': { el: 0, addEventListener: 1 },
    'public/packs/pack-settings-view.ts': { el: 5, addEventListener: 0 },
    'public/packs/pack-views.ts': { el: 2, addEventListener: 0 },
    'public/packs/packs-catalog.ts': { el: 36, addEventListener: 1 },
    'public/page-registry.ts': { el: 3, addEventListener: 2 },
    'public/phone/board-row-reorder.ts': { el: 0, addEventListener: 7 },
    'public/phone/board-screen.ts': { el: 8, addEventListener: 1 },
    'public/phone/mobile-key-strip.ts': { el: 4, addEventListener: 18 },
    'public/phone/phone-shell.ts': { el: 13, addEventListener: 9 },
    'public/phone/terminal-screen.ts': { el: 10, addEventListener: 6 },
    'public/plan/plan-gate-panel.ts': { el: 7, addEventListener: 0 },
    'public/plan/plan-render.ts': { el: 23, addEventListener: 1 },
    'public/preview/preview-page.ts': { el: 4, addEventListener: 1 },
    'public/review/change-map-view.ts': { el: 17, addEventListener: 3 },
    'public/review/review-reader.ts': { el: 68, addEventListener: 15 },
    'public/review/review-store.ts': { el: 0, addEventListener: 1 },
    'public/sandboxed-frame.ts': { el: 1, addEventListener: 0 },
    'public/secrets/commit-signing.ts': { el: 12, addEventListener: 0 },
    'public/secrets/github-connect.ts': { el: 13, addEventListener: 1 },
    'public/secrets/secrets-settings.ts': { el: 24, addEventListener: 0 },
    'public/service-worker.ts': { el: 0, addEventListener: 4 },
    'public/session-card/card-account.ts': { el: 4, addEventListener: 3 },
    'public/session-card/card-debug.ts': { el: 1, addEventListener: 1 },
    'public/session-card/card-dom.ts': { el: 17, addEventListener: 3 },
    'public/session-card/card-events.ts': { el: 0, addEventListener: 11 },
    'public/session-card/card-model.ts': { el: 5, addEventListener: 2 },
    'public/session-card/card-problems.ts': { el: 10, addEventListener: 1 },
    'public/session-card/card-titles.ts': { el: 0, addEventListener: 7 },
    'public/session-card/lifecycle.ts': { el: 0, addEventListener: 1 },
    'public/session-card/modal.ts': { el: 2, addEventListener: 3 },
    'public/session-card/resume-dialog.ts': { el: 18, addEventListener: 4 },
    'public/session-card/secret-request-face.ts': { el: 26, addEventListener: 1 },
    'public/session-card/select-sheet.ts': { el: 4, addEventListener: 3 },
    'public/session-card/session-tick.ts': { el: 0, addEventListener: 1 },
    'public/session-card/session-wakes.ts': { el: 8, addEventListener: 2 },
    'public/session-card/workspace-repos-dialog.ts': { el: 5, addEventListener: 2 },
    'public/session-row.ts': { el: 10, addEventListener: 3 },
    'public/settings-link.ts': { el: 1, addEventListener: 0 },
    'public/settings/SettingsAccountMenu.tsx': { el: 0, addEventListener: 3 },
    'public/settings/SettingsPage.tsx': { el: 0, addEventListener: 1 },
    'public/settings/SettingsPanel.tsx': { el: 0, addEventListener: 3 },
    'public/settings/SettingsReadout.tsx': { el: 1, addEventListener: 0 },
    'public/settings/SettingsShortcutKeyControl.tsx': { el: 0, addEventListener: 3 },
    'public/settings/SettingsStatusSlot.tsx': { el: 2, addEventListener: 0 },
    'public/settings/settings-field-draft.ts': { el: 0, addEventListener: 1 },
    'public/settings/settings-panel-navigation.ts': { el: 0, addEventListener: 1 },
    'public/sheet-width.ts': { el: 1, addEventListener: 2 },
    'public/signal.ts': { el: 3, addEventListener: 2 },
    'public/state/seq-core.ts': { el: 0, addEventListener: 1 },
    'public/status-legend.ts': { el: 10, addEventListener: 0 },
    'public/status-paint.ts': { el: 0, addEventListener: 1 },
    'public/trace-panel.ts': { el: 24, addEventListener: 2 },
    'public/ui/Dialog.tsx': { el: 0, addEventListener: 5 },
    'public/ui/PopupMenu.tsx': { el: 0, addEventListener: 2 },
    'public/ui/button.ts': { el: 2, addEventListener: 1 },
    'public/ui/checkbox.ts': { el: 4, addEventListener: 2 },
    'public/ui/copy-button.ts': { el: 2, addEventListener: 1 },
    'public/ui/disclosure.ts': { el: 5, addEventListener: 1 },
    'public/ui/empty-state.ts': { el: 4, addEventListener: 0 },
    'public/ui/field.ts': { el: 4, addEventListener: 0 },
    'public/ui/keycap.ts': { el: 3, addEventListener: 0 },
    'public/ui/meter.ts': { el: 2, addEventListener: 0 },
    'public/ui/notice.ts': { el: 5, addEventListener: 1 },
    'public/ui/popup-menu.ts': { el: 0, addEventListener: 7 },
    'public/ui/section-heading.ts': { el: 5, addEventListener: 0 },
    'public/ui/segmented.ts': { el: 1, addEventListener: 2 },
    'public/ui/select.ts': { el: 2, addEventListener: 1 },
    'public/ui/store-signal.ts': { el: 0, addEventListener: 1 },
    'public/ui/switch.ts': { el: 1, addEventListener: 1 },
    'public/ui/tag.ts': { el: 1, addEventListener: 0 },
    'public/ui/text-input.ts': { el: 2, addEventListener: 2 },
    'public/whiteboard/board-context-menu.ts': { el: 3, addEventListener: 4 },
    'public/whiteboard/board-edit.ts': { el: 1, addEventListener: 22 },
    'public/whiteboard/board-inspect.ts': { el: 30, addEventListener: 6 },
    'public/whiteboard/board-media-layer.ts': { el: 18, addEventListener: 4 },
    'public/whiteboard/boards-view.ts': { el: 40, addEventListener: 27 },
    'public/whiteboard/deck-frame.ts': { el: 0, addEventListener: 1 },
    'public/whiteboard/deck-viewer.ts': { el: 0, addEventListener: 3 },
    'public/whiteboard/media-zoom.ts': { el: 0, addEventListener: 8 },
    'public/whiteboard/sheet-editor.ts': { el: 3, addEventListener: 5 },
    'public/your-day-tip.ts': { el: 0, addEventListener: 1 },
  },
  frozen: {
    'public/arena/arena-panel.ts': { el: 26, addEventListener: 1 },
    'public/arena/new-race-form.ts': { el: 32, addEventListener: 1 },
    'public/arena/race-card.ts': { el: 72, addEventListener: 0 },
    'public/arena/setup-controls.ts': { el: 3, addEventListener: 0 },
    'public/community/community-panel.ts': { el: 73, addEventListener: 6 },
    'public/community/community-setup-card.ts': { el: 9, addEventListener: 3 },
    'public/flying-animal-preview.ts': { el: 4, addEventListener: 0 },
    'public/flying-animals-gallery.ts': { el: 5, addEventListener: 1 },
    'public/flying-animals.ts': { el: 0, addEventListener: 1 },
    'public/github/pr-queue-columns.ts': { el: 7, addEventListener: 0 },
    'public/github/review-queue-board.ts': { el: 10, addEventListener: 9 },
    'public/github/review-queue-panel.ts': { el: 16, addEventListener: 9 },
    'public/github/review-setup-card.ts': { el: 26, addEventListener: 6 },
    'public/github/review-skill-notice.ts': { el: 3, addEventListener: 1 },
    'public/github/team-review-detail-parts.ts': { el: 79, addEventListener: 3 },
    'public/github/team-review-detail-views.ts': { el: 61, addEventListener: 1 },
    'public/github/team-review-panel.ts': { el: 3, addEventListener: 0 },
    'public/github/team-review-queue-row.ts': { el: 21, addEventListener: 0 },
    'public/merge-celebration.ts': { el: 0, addEventListener: 1 },
    'public/merge-celebration/bullseye-scene.ts': { el: 6, addEventListener: 0 },
    'public/merge-celebration/celebration-player.ts': { el: 13, addEventListener: 0 },
    'public/merge-celebration/headshot-scene.ts': { el: 5, addEventListener: 0 },
    'public/merge-celebration/royal-flush-scene.ts': { el: 7, addEventListener: 0 },
    'public/merge-celebration/strike-scene.ts': { el: 7, addEventListener: 0 },
    'public/merge-celebration/swish-scene.ts': { el: 5, addEventListener: 0 },
    'public/nyan-cat.ts': { el: 0, addEventListener: 4 },
    'public/radar/radar-panel.ts': { el: 46, addEventListener: 2 },
    'public/usage/usage-panel.ts': { el: 99, addEventListener: 1 },
    'public/wargames/turn-track.ts': { el: 15, addEventListener: 1 },
    'public/wargames/wargames-diplomacy-log.ts': { el: 10, addEventListener: 0 },
    'public/wargames/wargames-economy-lens.ts': { el: 26, addEventListener: 6 },
    'public/wargames/wargames-economy.ts': { el: 38, addEventListener: 0 },
    'public/wargames/wargames-inspector.ts': { el: 25, addEventListener: 1 },
    'public/wargames/wargames-map.ts': { el: 0, addEventListener: 8 },
    'public/wargames/wargames-panel.ts': { el: 193, addEventListener: 3 },
  },
  excluded: {
    'public/chat/stick-to-bottom.ts': { el: 0, addEventListener: 3 },
    'public/doc-editor/doc-editor-ui.ts': { el: 8, addEventListener: 7 },
    'public/doc-editor/markup-pane.ts': { el: 41, addEventListener: 27 },
    'public/session-card/selection-mirror.ts': { el: 4, addEventListener: 1 },
    'public/session-card/terminal-data-socket.ts': { el: 2, addEventListener: 6 },
    'public/session-card/terminal-input.ts': { el: 0, addEventListener: 6 },
    'public/session-card/terminal-link-popup.ts': { el: 13, addEventListener: 8 },
    'public/session-card/terminal-links.ts': { el: 0, addEventListener: 2 },
    'public/session-card/terminal-notices.ts': { el: 7, addEventListener: 0 },
    'public/session-card/terminal-setup.ts': { el: 0, addEventListener: 3 },
    'public/session-card/touch-scroll.ts': { el: 0, addEventListener: 5 },
    'public/session-card/webgl-pool.ts': { el: 0, addEventListener: 1 },
    'public/whiteboard/board-gl-renderer.ts': { el: 0, addEventListener: 2 },
    'public/whiteboard/board-paint-worker.ts': { el: 0, addEventListener: 4 },
  },
};

const IMPERATIVE_CALL_KINDS = ['el', 'addEventListener'] as const;

function imperativeRatchetViolationsIn(
  liveCountsByPath: Readonly<ImperativeCountsByPath>,
  recorded: Buckets<ImperativeCountsByPath>,
): string[] {
  const prefixesByFeature = readFrozenPathPrefixesByFeature();
  const violations: string[] = [];
  const recordedBucketByPath = new Map<string, (typeof RATCHET_BUCKETS)[number]>();
  for (const bucket of RATCHET_BUCKETS) {
    for (const repoPath of Object.keys(recorded[bucket])) recordedBucketByPath.set(repoPath, bucket);
  }

  for (const [repoPath, recordedBucket] of recordedBucketByPath) {
    const ruleBucket = bucketOfPath(repoPath, prefixesByFeature);
    if (ruleBucket === recordedBucket) continue;
    violations.push(`${repoPath} is recorded under ${recordedBucket} but the bucket rule puts it in ${ruleBucket}: move it, since frozen and excluded change only with tests/gates/frozen-paths.json or the rule in tests/helpers/ratchet-buckets.ts`);
  }

  const zeroCounts: ImperativeCallCounts = { el: 0, addEventListener: 0 };
  for (const [repoPath, liveCounts] of Object.entries(liveCountsByPath)) {
    const recordedBucket = recordedBucketByPath.get(repoPath);
    const recordedCounts = recordedBucket === undefined ? zeroCounts : recorded[recordedBucket][repoPath] ?? zeroCounts;
    for (const callKind of IMPERATIVE_CALL_KINDS) {
      if (liveCounts[callKind] > recordedCounts[callKind]) {
        violations.push(`${repoPath} has ${liveCounts[callKind]} ${callKind}( calls, ${recordedCounts[callKind]} recorded: the count only goes down, so write the new UI as a Solid .tsx component following public/AGENTS.md`);
      }
      if (liveCounts[callKind] < recordedCounts[callKind]) {
        violations.push(`${repoPath} now has ${liveCounts[callKind]} ${callKind}( calls: lower its recorded count from ${recordedCounts[callKind]} (node scripts/ui-imperative-inventory.ts prints the table)`);
      }
    }
  }

  for (const repoPath of recordedBucketByPath.keys()) {
    if (Object.hasOwn(liveCountsByPath, repoPath)) continue;
    violations.push(`${repoPath} has no el( or addEventListener( call left, or is gone: delete its recorded entry`);
  }
  return violations;
}

test('no public file grows its el( or addEventListener( count past the recorded ratchet', () => {
  const liveCountsByPath = collectImperativeCounts();
  assert.ok(Object.keys(liveCountsByPath).length > 50, 'expected to scan public/ and find imperative calls');
  const violations = imperativeRatchetViolationsIn(liveCountsByPath, RECORDED_IMPERATIVE_COUNTS);
  assert.deepEqual(violations, [], `Imperative UI ratchet violations:\n  ${violations.join('\n  ')}`);
});

test('ui-imperative-ratchet gate fails on a planted el( in a recorded file, a new file, a lowered count, a gone file and a wrongly bucketed file', () => {
  const recorded: Buckets<ImperativeCountsByPath> = {
    pending: {
      'public/planted-view.ts': { el: 2, addEventListener: 1 },
      'public/planted-lowered.ts': { el: 3, addEventListener: 0 },
      'public/planted-gone.ts': { el: 1, addEventListener: 0 },
      'public/arena/planted-panel.ts': { el: 1, addEventListener: 0 },
    },
    frozen: {},
    excluded: {},
  };
  const live: ImperativeCountsByPath = {
    'public/planted-view.ts': countImperativeCalls("el('div'); el('span'); el('p'); node.addEventListener('click', go); x.el('no'); function el(tag) {}"),
    'public/planted-new.ts': countImperativeCalls("host.addEventListener('keydown', onKey);"),
    'public/planted-lowered.ts': { el: 1, addEventListener: 0 },
    'public/arena/planted-panel.ts': { el: 1, addEventListener: 0 },
  };
  const violations = imperativeRatchetViolationsIn(live, recorded);
  assert.ok(violations.some((entry) => entry.startsWith('public/planted-view.ts has 3 el( calls, 2 recorded')), violations.join(' | '));
  assert.ok(violations.some((entry) => entry.startsWith('public/planted-new.ts has 1 addEventListener( calls, 0 recorded')), violations.join(' | '));
  assert.ok(violations.some((entry) => entry.startsWith('public/planted-lowered.ts now has 1 el( calls')), violations.join(' | '));
  assert.ok(violations.some((entry) => entry.startsWith('public/planted-gone.ts has no')), violations.join(' | '));
  assert.ok(violations.some((entry) => entry.startsWith('public/arena/planted-panel.ts is recorded under pending but the bucket rule puts it in frozen')), violations.join(' | '));
  assert.equal(violations.filter((entry) => entry.startsWith('public/planted-view.ts') && entry.includes('addEventListener')).length, 0, violations.join(' | '));

  const disguisedCalls = countImperativeCalls([
    "import { el as buildElement, svgEl } from '../dom-helpers.ts';",
    "import * as dom from './dom-helpers';",
    "buildElement('div'); el<'p'>('p'); el ('span'); dom.el('a'); svgEl('g');",
    "target['addEventListener']('click', go); host.addEventListener ('keydown', onKey);",
  ].join('\n'));
  assert.deepEqual(disguisedCalls, { el: 4, addEventListener: 2 });
});
