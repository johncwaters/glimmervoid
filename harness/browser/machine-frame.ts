import assert from 'node:assert/strict';
import path from 'node:path';
import type { Page } from 'playwright-core';

import { verifyAddSessionOnMachine, verifyPickerWithNoMachine } from './machine-add-session.ts';
import { linkMachine, MACHINE_NAME, startMachine, stopServer, unlinkMachine } from './second-machine.ts';

interface MachineFrameOptions {
  page: Page;
  isPhone: boolean;
  projectDirectory: string;
  shotPrefix: string;
}

export async function verifyMachineFrame({ page, isPhone, projectDirectory, shotPrefix }: MachineFrameOptions): Promise<string> {
  const tempDirectory = path.resolve(projectDirectory, '..', '..');
  if (isPhone) await page.locator('#phone-key-board').click();
  assert.equal(await page.locator('.machine-line, .remote-session, .remote-view').count(), 0, 'with no machine linked nothing of the feature is drawn');
  await page.screenshot({ path: `${shotPrefix}--no-machine.png` });
  await verifyPickerWithNoMachine(page, shotPrefix);
  const machine = await startMachine(tempDirectory, path.join(tempDirectory, `machine-${isPhone ? 'phone' : 'desktop'}`));
  try {
    await linkMachine(machine);
    await verifyAddSessionOnMachine({ page, isPhone, machineName: MACHINE_NAME, shotPrefix }, {
      pause: () => { machine.server.kill('SIGSTOP'); },
      resume: () => { machine.server.kill('SIGCONT'); },
      stop: () => stopServer(machine.server),
      start: async () => { machine.server = await machine.start(); },
    });
  } finally {
    await unlinkMachine(machine);
    await stopServer(machine.server);
  }
  return 'the picker of a second backend showed in one frame in place of the home picker, and every session it started opened in the home session view';
}
