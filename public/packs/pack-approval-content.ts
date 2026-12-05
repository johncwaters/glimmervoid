import { flush } from 'solid-js';
import type { PackRow } from '#shared/contracts/control/pack-messages.ts';
import { SESSIONS_ACT_GRANT_TEXT } from '#shared/contracts/pack-bridge.ts';
import { REVIEW_ACTIONS_GRANT_TEXT } from '#shared/contracts/reviews.ts';
import { packVaultName } from '#shared/contracts/secrets.ts';
import { packGrantSections, packKindLabels } from '#shared/pack-approval.ts';
import { DEFAULT_REPLY_TIMEOUT_MS, requestFailureText } from '../action-status.ts';
import { sendControlRequest } from '../control-ws.ts';
import { createModalOverlay } from '../session-card/modal.ts';
import { COMMUNITY_ICON_PATH, TERMINAL_ICON_PATH } from '../svg-dom.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { openFirstPackPanel } from './pack-views.ts';
import { requestSettings } from './pack-settings-view.ts';
import { mountPackApproval } from './PackApproval.tsx';
import type { PackApprovalView, PackDetailLine, PackRequestStatus } from './PackApproval.tsx';
import packApproveAction from '../state/actions/pack-approve.ts';
import { packsSnapshot, watchPacksCollection } from '../state/collections/packs.ts';
import './pack-approval-content.css';

type PackApprovalControls = { close: () => void; showsSettings?: boolean; onRepainted?: () => void };
type PackRequestOutcome = { ok: true } | { ok: false; error: string };

const STATE_LABELS: Record<PackRow['state'], string> = { pending: 'Needs approval', approved: 'Approved', invalid: 'Not loaded' };
const STATE_TONES = { pending: 'warning', approved: 'accent', invalid: 'failed' } as const;
const THEME_GLYPH_PATH = 'M8 2.5a5.5 5.5 0 1 0 0 11z M8 2.5a5.5 5.5 0 0 1 0 11';
const PANEL_GLYPH_PATH = 'M2.5 3.5h11v9h-11z M2.5 6h11 M6 6v6.5';

export function kindGlyphPath(kinds: readonly string[]): string {
  if (kinds.includes('Panel')) return PANEL_GLYPH_PATH;
  if (kinds.some((kind) => kind.endsWith('theme') || kind.endsWith('themes'))) return THEME_GLYPH_PATH;
  if (kinds.includes('Community sources')) return COMMUNITY_ICON_PATH;
  return TERMINAL_ICON_PATH;
}

const approvalStatusByPackName = createSyncedSignal<ReadonlyMap<string, PackRequestStatus>>(new Map());

function showPackStatus(packName: string, status: PackRequestStatus): void {
  approvalStatusByPackName.update((previous) => new Map(previous).set(packName, status));
}

function clearPackStatus(packName: string): void {
  approvalStatusByPackName.update((previous) => new Map([...previous].filter(([statusPackName]) => statusPackName !== packName)));
}

async function requestPackApproval(fingerprint: string, packName: string): Promise<PackRequestOutcome> {
  const outcome = await packApproveAction({ fingerprint, packName });
  if (!outcome.ok) return { ok: false, error: outcome.error.message };
  return { ok: true };
}

async function requestDismissal(packName: string): Promise<PackRequestOutcome> {
  try {
    const response = await sendControlRequest('pack-request-dismiss', { pack: packName }, { timeoutMs: DEFAULT_REPLY_TIMEOUT_MS });
    if (response.type !== 'pack-request-dismiss-result') return { ok: false, error: 'Unexpected dismiss reply.' };
    return response.ok ? { ok: true } : { ok: false, error: response.error ?? 'Could not dismiss this request.' };
  } catch (error) {
    return { ok: false, error: requestFailureText(error, DEFAULT_REPLY_TIMEOUT_MS) };
  }
}

async function runPackRequest(packName: string, busyText: string, request: () => Promise<PackRequestOutcome>, close: () => void, closesOnSuccess = true): Promise<boolean> {
  showPackStatus(packName, { tone: 'busy', text: busyText });
  const outcome = await request();
  if (!outcome.ok) {
    showPackStatus(packName, { tone: 'error', text: outcome.error });
    return false;
  }
  clearPackStatus(packName);
  if (closesOnSuccess) close();
  return true;
}

async function approve(row: PackRow, controls: PackApprovalControls, close: () => void): Promise<void> {
  const fingerprint = row.fingerprint;
  if (fingerprint === null) return;
  const staysOnSetup = row.settings.length > 0 && controls.showsSettings === true;
  const isApproved = await runPackRequest(row.name, `Approving ${row.name}`, () => requestPackApproval(fingerprint, row.name), close, !staysOnSetup);
  if (isApproved && !staysOnSetup) openFirstPackPanel(row.name);
}

function dismiss(row: PackRow, close: () => void): void {
  void runPackRequest(row.name, `Dismissing the request for ${row.name}`, () => requestDismissal(row.name), close);
}

function commandsText(row: PackRow): string | null {
  const commandLines = [
    ...(row.community?.sources ?? []).map((source) => `${source.label} source: ${source.command.join(' ')}`),
    ...row.jobs.map((job) => `Job ${job.label}: ${job.command.join(' ')}`),
    ...row.hooks.map((hook) => `Hook ${hook.id}: ${hook.command.join(' ')}`),
  ];
  return commandLines.length === 0 ? null : commandLines.join('\n');
}

function sessionsLine(sessions: PackRow['sessions']): string | null {
  if (!sessions?.dangerouslySkipPermissions) return null;
  const guardrails = sessions.saneYolo === undefined ? 'Sane YOLO as in your settings' : `Sane YOLO ${sessions.saneYolo ? 'on' : 'off'}`;
  return `Sessions its launchers and panels start skip permission prompts (${guardrails})`;
}

const ACT_GRANT_TEXT_BY_ACT: { readonly [Act in PackRow['panels'][number]['acts'][number]]: string } = {
  reviews: `acts as you in Reviews without asking: may ${REVIEW_ACTIONS_GRANT_TEXT}`,
  sessions: `may ${SESSIONS_ACT_GRANT_TEXT} without asking`,
};

function textLine(text: string): PackDetailLine {
  return { kind: 'text', text };
}

function warningLine(text: string): PackDetailLine {
  return { kind: 'warning', text };
}

function promptLine(text: string): PackDetailLine {
  return { kind: 'prompt', text };
}

function panelLines(row: PackRow): PackDetailLine[] {
  return row.panels.map((panel) => {
    const readsText = panel.reads.length === 0 ? ', reads nothing from the dashboard' : `, reads ${panel.reads.join(', ')}`;
    const actsText = panel.acts.map((act) => `; ${ACT_GRANT_TEXT_BY_ACT[act]}`).join('');
    return textLine(`Panel: ${panel.label}${readsText}${actsText}`);
  });
}

function steeringWarning(row: PackRow): PackDetailLine[] {
  const startsSessions = row.panels.some((panel) => panel.acts.includes('sessions'));
  if (!startsSessions) return [];
  const readsReviews = row.panels.some((panel) => panel.reads.includes('reviews'));
  const readsProviders = row.statusUrls.length > 0 && row.panels.some((panel) => panel.reads.includes('providers'));
  const outsideTexts = [...(readsReviews ? ['pull request text other people wrote'] : []), ...(readsProviders ? ['incident text the status pages write'] : [])];
  if (outsideTexts.length === 0) return [];
  return [warningLine(`This pack reads ${outsideTexts.join(' and ')} and can start agents, and its panels share one store, so that text could steer what it runs`)];
}

function launcherLines(row: PackRow): PackDetailLine[] {
  return row.launchers.flatMap((launcher) => {
    const setup = [launcher.model, launcher.effort].filter((choice): choice is string => choice !== null);
    const heading = `Launcher: ${launcher.label} starts ${launcher.agent}${setup.length === 0 ? '' : ` (${setup.join(', ')})`} in ${launcher.project}${launcher.schedule === null ? '' : `, and also on the cron schedule ${launcher.schedule} in your timezone,`} with this prompt:`;
    return [textLine(heading), promptLine(launcher.prompt)];
  });
}

const PACK_AGENT_GRANT_TEXT = "Every session's agent follows these skills and reads this file.";

function agentLines(row: PackRow): PackDetailLine[] {
  const agent = row.agent;
  if (agent === null || (agent.context === null && agent.skills.length === 0)) return [];
  return [
    warningLine(PACK_AGENT_GRANT_TEXT),
    ...(agent.context === null ? [] : [textLine(`Context file ${agent.context.path}:`), promptLine(agent.context.text)]),
    ...agent.skills.flatMap((skill) => [textLine(`Skill ${skill.name} (${skill.path}/SKILL.md):`), promptLine(skill.text)]),
  ];
}

function mcpServerLines(row: PackRow): PackDetailLine[] {
  return row.mcpServers.flatMap((server) => [
    textLine(`MCP server: ${server.name} at ${server.url}, added to every session you start; with no secret the agent asks you to sign in`),
    ...server.notes.map(warningLine),
  ]);
}

function packLines(row: PackRow): PackDetailLine[] {
  const sessionsText = sessionsLine(row.sessions);
  const lines = [
    `Folder: ${row.dir}`,
    ...(row.statusUrls.length === 0 ? [] : [`Status pages it reads every five minutes for its panels: ${row.statusUrls.join(', ')}`]),
    ...(row.themes.length === 0 ? [] : [`Themes: ${row.themes.map((theme) => `${theme.label} (${theme.mode})`).join(', ')}`]),
    ...(row.files.length === 0 ? [] : [`Files: ${row.files.join(', ')}`]),
    ...(row.needs.length === 0 ? [] : [`Needs: ${row.needs.join(', ')}`]),
    ...(row.missingRequires.length === 0 ? [] : [`Missing here: ${row.missingRequires.join(', ')}; the pack stays off until this machine has them`]),
    ...row.settings.filter((setting) => setting.kind === 'secret').map((setting) => `Vault key: ${setting.label} as ${packVaultName(row.name, setting.key)}`),
  ];
  const commands = commandsText(row);
  return [
    ...(commands === null ? [] : [promptLine(commands)]),
    ...lines.map(textLine),
    ...panelLines(row),
    ...steeringWarning(row),
    ...launcherLines(row),
    ...agentLines(row),
    ...mcpServerLines(row),
    ...(sessionsText === null ? [] : [warningLine(sessionsText)]),
    ...row.errors.map(warningLine),
  ];
}

function packApprovalViewOf(packName: string, controls: PackApprovalControls): PackApprovalView | null {
  const status = packsSnapshot();
  const row = status?.packs.find((candidate) => candidate.name === packName);
  if (!row) return null;
  const showsSettings = controls.showsSettings === true && row.state === 'approved' && row.settings.length > 0;
  const isOffHere = row.state === 'approved' && row.missingRequires.length > 0;
  return {
    row,
    title: row.version === null ? row.name : `${row.name} v${row.version}`,
    glyphPath: kindGlyphPath(packKindLabels({ ...row, communitySources: row.community?.sources ?? [] })),
    stateLabel: isOffHere ? 'Off here' : STATE_LABELS[row.state],
    stateTone: isOffHere ? 'warning' : STATE_TONES[row.state],
    isApproved: row.state === 'approved',
    isOffHere,
    isApprovable: row.fingerprint !== null && row.state === 'pending' && row.errors.length === 0,
    hasPanel: status?.panels.some((panel) => panel.pack === row.name) ?? false,
    grantSections: packGrantSections(row),
    detailLines: packLines(row),
    settingsKey: showsSettings ? `fingerprint ${row.fingerprint ?? 'none'}` : null,
  };
}

export function buildPackApprovalContent(packName: string, controls: PackApprovalControls): HTMLElement {
  const shownView = createSyncedSignal(packApprovalViewOf(packName, controls));
  const closeContent = (): void => {
    stopWatchingPacks();
    controls.close();
  };
  const content = mountPackApproval({
    packName,
    view: shownView.read,
    status: () => approvalStatusByPackName.read().get(packName),
    requestSettings,
    approve: (row) => { void approve(row, controls, closeContent); },
    dismiss: (row) => dismiss(row, closeContent),
    openPanel: () => {
      closeContent();
      openFirstPackPanel(packName);
    },
  });
  const stopWatchingPacks = watchPacksCollection(() => {
    if (!content.isConnected) {
      stopWatchingPacks();
      return;
    }
    shownView.update(packApprovalViewOf(packName, controls));
    flush();
    controls.onRepainted?.();
  });
  return content;
}

export function openPackDetail(packName: string): void {
  if (packsSnapshot() !== null) {
    openLoadedPackDetail(packName);
    return;
  }
  const stopWaitingForPacks = watchPacksCollection(() => {
    if (packsSnapshot() === null) return;
    stopWaitingForPacks();
    openLoadedPackDetail(packName);
  });
}

function openLoadedPackDetail(packName: string): void {
  const { dialog, close } = createModalOverlay({ dialogClass: 'dialog packs-detail-dialog' });
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-label', `Pack ${packName}`);
  dialog.append(buildPackApprovalContent(packName, { close, showsSettings: true }));
}
