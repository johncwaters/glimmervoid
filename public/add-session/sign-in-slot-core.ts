import type { AgentAccountLogin, AgentAccountStatus } from '#shared/contracts/agent-accounts.ts';
import type { SignInAgent } from '#shared/contracts/control-messages.ts';
import type { ActionStatusTone } from '../ui/ActionStatusLine.tsx';

export type SignInBox =
  | { readonly kind: 'idle'; readonly failureText: string | null }
  | { readonly kind: 'waiting'; readonly pageUrl: string | null; readonly takesPaste: boolean; readonly reasonText: string | null }
  | { readonly kind: 'listing'; readonly errorText: string | null };

interface SignInTexts {
  heading: string;
  body: string;
  statusTone: ActionStatusTone | null;
  statusText: string;
}

export const AGENT_SIGNED_IN_FOR_MODELS: SignInAgent = 'pi';
const NO_MODEL_YET_TEXT = 'no model yet';
const SIGN_IN_FOR_MODELS_TEXT = `pi has no OpenRouter models yet. To sign in, press "${NO_MODEL_YET_TEXT}" or type /login in pi.`;
const SIGN_IN_ON_MACHINE_TEXT = 'pi has no OpenRouter models until it is signed in there. Type /login in the session.';
const SIGN_IN_ON_START_TEXT = 'The session opens on its sign-in; follow it in the terminal once.';
const STOPPED_TEXT = 'The sign-in was stopped.';
const TEXTS_BY_KIND: Readonly<Record<SignInBox['kind'], Pick<SignInTexts, 'heading' | 'body'>>> = {
  idle: {
    heading: 'Sign in to pick a model',
    body: 'pi runs models on your OpenRouter account. pi keeps the sign-in on this machine; Glimmervoid never stores it.',
  },
  waiting: { heading: 'Finish on the OpenRouter page', body: 'Approve it there and your models show up here.' },
  listing: { heading: 'Signed in', body: 'Your models show up here as soon as pi lists them.' },
};

export function signInBoxOf(loginWithoutModels: AgentAccountLogin | null, listErrorText: string | null): SignInBox | null {
  switch (loginWithoutModels?.state) {
    case 'signed-out':
      return { kind: 'idle', failureText: null };
    case 'failed':
      return { kind: 'idle', failureText: loginWithoutModels.reason };
    case 'connecting':
      return { kind: 'waiting', pageUrl: loginWithoutModels.verificationUrl, takesPaste: loginWithoutModels.needsPastedCode, reasonText: loginWithoutModels.reason };
    case 'signed-in':
      return { kind: 'listing', errorText: listErrorText };
    default:
      return null;
  }
}

export function missingModelTextOf(signInBox: SignInBox | null): string {
  return signInBox === null ? 'no model' : NO_MODEL_YET_TEXT;
}

export function modelSignInHintOf(loginWithoutModels: AgentAccountLogin | null, { isHomeMachine, isBoxShown }: { isHomeMachine: boolean; isBoxShown: boolean }): string {
  if (loginWithoutModels === null || loginWithoutModels.state === 'signed-in' || loginWithoutModels.state === 'unchecked') return '';
  if (!isHomeMachine) return SIGN_IN_ON_MACHINE_TEXT;
  return isBoxShown ? '' : SIGN_IN_FOR_MODELS_TEXT;
}

export function startSignInHintOf(
  account: AgentAccountStatus | null,
  agentLabel: string | null,
  formatAccountSummary: (account: AgentAccountStatus | null) => string,
): string {
  if (account?.login.state !== 'signed-out' || account.login.reason !== null) return '';
  const signedOutPrefix = account.accountId === null ? `${agentLabel} is not signed in yet.` : formatAccountSummary(account);
  return `${signedOutPrefix} ${SIGN_IN_ON_START_TEXT}`;
}

function failureOf(box: SignInBox): string | null {
  switch (box.kind) {
    case 'idle':
      return box.failureText;
    case 'waiting':
      return box.reasonText;
    case 'listing':
      return box.errorText === null ? null : `pi could not list its models: ${box.errorText}`;
  }
}

export function signInTextsOf(box: SignInBox, pressFailureText: string, wasStopped: boolean): SignInTexts {
  const failureText = pressFailureText || failureOf(box);
  if (failureText) return { ...TEXTS_BY_KIND[box.kind], statusTone: 'error', statusText: failureText };
  return { ...TEXTS_BY_KIND[box.kind], statusTone: null, statusText: wasStopped && box.kind === 'idle' ? STOPPED_TEXT : '' };
}
