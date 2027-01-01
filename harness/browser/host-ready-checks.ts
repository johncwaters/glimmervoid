import type { Page } from 'playwright-core';
import { hostReadyOf } from '../../server/core/ready-host-core.ts';
import { CommitSigningStatus } from '../../shared/contracts/commit-signing.ts';
import { GithubConnection } from '../../shared/contracts/watcher-link.ts';
import { pollFor } from './review-changes.ts';

const OFFER_WAIT_MS = 12_000;

export function hostReadyWithSigning(login: string, signing: Record<string, unknown> | null) {
  return hostReadyOf({
    connectedLogin: login, connectedAccounts: [login], githubState: 'connected', ownIdentity: null, gh: { kind: 'missing' },
    signing: signing === null ? null : CommitSigningStatus.parse(signing),
  });
}

export function hostReadyWithGithub(answered: Record<string, unknown> | null) {
  const connection = answered === null ? null : GithubConnection.parse(answered);
  const isConnected = connection?.state === 'connected';
  return hostReadyOf({
    connectedLogin: isConnected ? connection.login : null, connectedAccounts: isConnected ? connection.accounts : [],
    githubState: connection?.state ?? null, ownIdentity: null, gh: { kind: 'missing' }, signing: null,
  });
}

export async function announceHostReadyChange(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const url = '/host-ready/host-ready-changes.ts';
    const { announceHostReadyChanged } = await import(url) as { announceHostReadyChanged: () => void };
    announceHostReadyChanged();
  });
}

export async function offers(readControls: () => Promise<readonly string[]>, controls: readonly string[]): Promise<void> {
  await pollFor(`the row offers ${controls.join(', ')}`, OFFER_WAIT_MS, async () => ((await readControls()).join() === controls.join() ? true : null));
}
