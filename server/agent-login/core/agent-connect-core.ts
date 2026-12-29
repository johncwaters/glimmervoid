import type { AgentLoginStatus, ConnectableAgent, SignInAgent } from '../../../shared/contracts/control-messages.ts';

const CONNECT_TIMEOUT_MS = 16 * 60 * 1000;
const CONNECT_OUTPUT_LIMIT = 64 * 1024;
const PASTED_CODE_LIMIT = 512;

type LoginSource = 'host' | 'glimmervoid';

interface ConnectRecipe {
  loginArgs: string[];
  statusArgs: string[];
  displayName: string;
  oldestVersion?: string;
}

interface AddedAccountRecipe {
  logoutArgs: string[];
  homeEnvKey: 'CLAUDE_CONFIG_DIR' | 'CODEX_HOME';
}

const CONNECT_RECIPES: Readonly<Record<SignInAgent, ConnectRecipe>> = Object.freeze({
  'claude-code': { loginArgs: ['auth', 'login', '--claudeai'], statusArgs: ['auth', 'status'], displayName: 'Claude Code' },
  codex: { loginArgs: ['login', '--device-auth'], statusArgs: ['login', 'status'], displayName: 'Codex' },
  pi: { loginArgs: ['auth', 'login', 'openrouter', '--no-browser'], statusArgs: ['auth', 'check', '--provider', 'openrouter', '--json'], displayName: 'pi', oldestVersion: '1.5.1' },
});

const ADDED_ACCOUNT_RECIPES: Readonly<Record<ConnectableAgent, AddedAccountRecipe>> = Object.freeze({
  'claude-code': { logoutArgs: ['auth', 'logout'], homeEnvKey: 'CLAUDE_CONFIG_DIR' },
  codex: { logoutArgs: ['logout'], homeEnvKey: 'CODEX_HOME' },
});

const ESCAPE = String.fromCharCode(27);
const BELL = String.fromCharCode(7);
const OSC_SEQUENCE = new RegExp(`${ESCAPE}\\][^${BELL}${ESCAPE}]*(?:${BELL}|${ESCAPE}\\\\)`, 'g');
const CSI_SEQUENCE = new RegExp(`${ESCAPE}\\[[0-?]*[ -/]*[@-~]`, 'g');
const URL_END = `\\s"'<>${BELL}${ESCAPE}`;
const FULLY_PRINTED_URL_PATTERN = new RegExp(`https://[^${URL_END}]+(?=[${URL_END}])`, 'g');
const DEVICE_CODE_PATTERN = /\b[A-Z0-9]{4,5}-[A-Z0-9]{4,6}\b/;

const PI_PASTE_REFUSED_TEXT = 'OpenRouter did not accept that address. Sign in again and paste the whole address the new page ends on.';
const PI_UNREACHABLE_TEXT = 'pi could not reach OpenRouter. Check the connection of this machine and sign in again.';
const PI_UNFINISHED_TEXT = 'The OpenRouter sign-in did not finish. Try again.';
const PI_UNREADABLE_SETTINGS_TEXT = 'pi cannot read its own settings. Fix auth.json or models.json in the pi folder, then open Add session again.';
const PI_PASTE_REFUSED_PATTERN = /missing authorization code|key exchange failed \(HTTP 4(?!08|29)\d\d\)/i;
const PI_UNREACHABLE_PATTERN = /fetch failed|token exchange timed out/i;

interface ConnectPrompt {
  verificationUrl: string | null;
  userCode: string | null;
  needsPastedCode: boolean;
}

function appendConnectOutput(previousOutput: string, chunk: string): string {
  const combined = previousOutput + chunk;
  return combined.length > CONNECT_OUTPUT_LIMIT ? combined.slice(-CONNECT_OUTPUT_LIMIT) : combined;
}

function urlsIn(text: string): string[] {
  return [...text.matchAll(FULLY_PRINTED_URL_PATTERN)].map(([url]) => url.replace(/[.,;)]+$/, ''));
}

function isVerificationUrl(agent: SignInAgent, url: string): boolean {
  if (agent === 'codex') return url.startsWith('https://auth.openai.com/');
  if (agent === 'pi') return url.startsWith('https://openrouter.ai/auth?');
  return url.includes('/oauth/authorize');
}

function readConnectPrompt(agent: SignInAgent, output: string): ConnectPrompt {
  const withoutCsi = output.replace(CSI_SEQUENCE, '');
  const urlInHyperlinks = urlsIn(withoutCsi).find((url) => isVerificationUrl(agent, url)) ?? null;
  const visibleText = withoutCsi.replace(OSC_SEQUENCE, '');
  if (agent === 'codex') {
    const afterCodeHeading = visibleText.split(/one-time code/i)[1] ?? '';
    return { verificationUrl: urlInHyperlinks, userCode: afterCodeHeading.match(DEVICE_CODE_PATTERN)?.[0] ?? null, needsPastedCode: false };
  }
  const pastePrompt = agent === 'pi' ? /paste the authorization code/i : /paste code here/i;
  return { verificationUrl: urlInHyperlinks, userCode: null, needsPastedCode: pastePrompt.test(visibleText) };
}

function isControlCharacter(character: string): boolean {
  const codePoint = character.charCodeAt(0);
  return codePoint < 32 || codePoint === 127;
}

function pastedCodeRefusal(code: string): string | null {
  const trimmed = code.trim();
  if (!trimmed) return 'Paste the code the sign-in page showed.';
  if (trimmed.length > PASTED_CODE_LIMIT) return 'That code is too long to be a sign-in code.';
  if ([...trimmed].some(isControlCharacter)) return 'That code contains control characters.';
  return null;
}

function idleLoginStatus(agent: SignInAgent, source: LoginSource | null): AgentLoginStatus {
  return {
    agent,
    state: source ? 'signed-in' : 'signed-out',
    source,
    verificationUrl: null,
    userCode: null,
    needsPastedCode: false,
    reason: null,
  };
}

function pastedCodeRejection(agent: SignInAgent, outputSincePastedCode: string | null): string | null {
  if (agent === 'pi' || outputSincePastedCode === null) return null;
  if (!/invalid code/i.test(outputSincePastedCode.replace(CSI_SEQUENCE, ''))) return null;
  return `${CONNECT_RECIPES[agent].displayName} did not accept that code. Copy the whole code from the sign-in page and paste it again.`;
}

function connectingStatus(agent: SignInAgent, prompt: ConnectPrompt, reason: string | null): AgentLoginStatus {
  return { agent, state: 'connecting', source: null, ...prompt, reason };
}

function failedStatus(agent: SignInAgent, reason: string): AgentLoginStatus {
  return { agent, state: 'failed', source: null, verificationUrl: null, userCode: null, needsPastedCode: false, reason };
}

function piFailureText(output: string): string {
  const visibleText = output.replace(CSI_SEQUENCE, '');
  if (PI_PASTE_REFUSED_PATTERN.test(visibleText)) return PI_PASTE_REFUSED_TEXT;
  return PI_UNREACHABLE_PATTERN.test(visibleText) ? PI_UNREACHABLE_TEXT : PI_UNFINISHED_TEXT;
}

function decideConnectExit({ agent, exitCode, output, source, wasCancelled, hasTimedOut }: {
  agent: SignInAgent;
  exitCode: number;
  output: string;
  source: LoginSource | null;
  wasCancelled: boolean;
  hasTimedOut: boolean;
}): AgentLoginStatus {
  const { displayName } = CONNECT_RECIPES[agent];
  if (source === 'glimmervoid') return idleLoginStatus(agent, source);
  if (hasTimedOut) return failedStatus(agent, `The ${displayName} sign-in was not finished within ${CONNECT_TIMEOUT_MS / 60_000} minutes. Connect again to get a new code.`);
  if (wasCancelled) return idleLoginStatus(agent, source);
  if (agent === 'pi') return failedStatus(agent, piFailureText(output));
  if (exitCode === 0) return failedStatus(agent, `${displayName} finished signing in but left no login Glimmervoid can read.`);
  return failedStatus(agent, `${displayName} sign-in stopped with exit code ${exitCode}. Connect again to retry.`);
}

interface AccountIdentity {
  isChecked: boolean;
  isSignedIn: boolean;
  plan: string | null;
  detail: string | null;
  problem?: string;
}

function textField(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function capitalized(word: string): string {
  return `${word.charAt(0).toUpperCase()}${word.slice(1)}`;
}

function readClaudeIdentity(statusOutput: string): AccountIdentity {
  const unchecked: AccountIdentity = { isChecked: false, isSignedIn: false, plan: null, detail: null };
  const signedOut: AccountIdentity = { isChecked: true, isSignedIn: false, plan: null, detail: null };
  const parsed: unknown = (() => {
    try {
      return JSON.parse(statusOutput);
    } catch {
      return null;
    }
  })();
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return unchecked;
  const status = Object.fromEntries(Object.entries(parsed));
  if (status.loggedIn !== true) return signedOut;
  const orgName = textField(status, 'orgName');
  const plan = textField(status, 'subscriptionType');
  const email = textField(status, 'email');
  const isPersonalOrg = orgName !== null && email !== null && orgName === `${email}'s Organization`;
  const planText = [isPersonalOrg ? 'Personal' : orgName, plan === null ? null : capitalized(plan)].filter((part) => part !== null).join(' ');
  const planOrNull = planText === '' ? null : planText;
  return { isChecked: true, isSignedIn: true, plan: planOrNull, detail: email };
}

function readPiIdentity(statusOutput: string, exitCode: number | null): AccountIdentity {
  if (statusOutput.includes('invalid_state')) return { isChecked: true, isSignedIn: false, plan: null, detail: null, problem: PI_UNREADABLE_SETTINGS_TEXT };
  const isSignedOut = exitCode === 1 && statusOutput.includes('credentials_not_configured');
  return { isChecked: exitCode === 0 || isSignedOut, isSignedIn: exitCode === 0, plan: null, detail: null };
}

function readAccountIdentity(agent: SignInAgent, statusOutput: string, exitCode: number | null): AccountIdentity {
  if (agent === 'claude-code') return readClaudeIdentity(statusOutput);
  if (agent === 'pi') return readPiIdentity(statusOutput, exitCode);
  return { isChecked: exitCode !== null, isSignedIn: exitCode === 0, plan: null, detail: statusOutput.trim().split('\n')[0] || null };
}

export {
  ADDED_ACCOUNT_RECIPES, CONNECT_RECIPES, readAccountIdentity, CONNECT_TIMEOUT_MS, appendConnectOutput, connectingStatus, decideConnectExit, idleLoginStatus,
  pastedCodeRefusal, pastedCodeRejection, readConnectPrompt,
};
export type { AccountIdentity, LoginSource };
