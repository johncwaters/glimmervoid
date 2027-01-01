import type { Page } from 'playwright-core';
import { verifyCardChrome } from './card-chrome.ts';
import type { ControlFaultController } from './continuity.ts';
import { verifyComponentRules } from './display-components.ts';
import { verifyDisplayPane } from './display-pane.ts';
import { verifyMachineAlert } from './machine-alert.ts';
import { verifyMachinePicker } from './machine-picker.ts';
import { verifyMachinePower } from './machine-power.ts';
import { verifyMachineSession } from './machine-session.ts';
import { verifyPaneLayout } from './pane-layout.ts';
import { assertRailFocusKept } from './rail-parity.ts';
import { verifyRailShell } from './rail-shell.ts';

interface PaneStepOptions {
  page: Page;
  faults: ControlFaultController;
  sessionId: string;
  projectDirectory: string;
  isPhone: boolean;
  shotPrefix: string;
}

const VERIFY_BY_STEP_KIND = {
  'assert-rail-focus-kept': assertRailFocusKept,
  'assert-card-chrome': verifyCardChrome,
  'assert-pane-layout': verifyPaneLayout,
  'assert-display-pane': verifyDisplayPane,
  'assert-display-components': verifyComponentRules,
  'assert-machine-alert': verifyMachineAlert,
  'assert-machine-picker': verifyMachinePicker,
  'assert-machine-power': verifyMachinePower,
  'assert-machine-session': verifyMachineSession,
  'assert-rail-shell': verifyRailShell,
} satisfies Record<string, (options: PaneStepOptions) => Promise<string>>;

type PaneStepKind = keyof typeof VERIFY_BY_STEP_KIND;

export function isPaneStep<AnyStep extends { kind: string }>(step: AnyStep): step is Extract<AnyStep, { kind: PaneStepKind }> {
  return Object.hasOwn(VERIFY_BY_STEP_KIND, step.kind);
}

export function verifyPaneStep(stepKind: PaneStepKind, options: PaneStepOptions): Promise<string> {
  return VERIFY_BY_STEP_KIND[stepKind](options);
}
