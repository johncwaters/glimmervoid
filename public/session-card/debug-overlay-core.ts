import { clock } from '#shared/clock.ts';

interface DecisionEntry {
  ts?: number;
  kind?: string;
  signal?: string;
  source?: string;
  action?: string;
  event?: string;
  active?: number;
  awaitingBackgroundTasks?: boolean;
  decision?: string;
  quietMs?: number;
  repeats?: number;
  category?: string;
  from?: string;
  to?: string;
  reason?: string;
}

interface TransitionEntry {
  timestamp?: number;
  from: string;
  to: string;
  event: string;
  detail?: { signal?: string; source?: string; deferred?: boolean } | null;
}

export interface DebugStatePayload {
  state: string;
  awaitingBackgroundTasks?: boolean;
  transitions: TransitionEntry[];
  detection?: {
    lastSignal?: { signal?: string; source?: string; confidence?: string } | null;
    hooksInjected?: boolean;
    hookSeen?: boolean;
    titleState?: { lastKind?: string; hasSeenSpinner?: boolean } | null;
    agents?: { active?: number; counted?: number; declared?: number; idleNames?: number; idleTasks?: number } | null;
    gate?: { heldForMs?: number; seq?: number; lastActivitySeq?: number } | null;
  } | null;
  decisions?: DecisionEntry[];
}

type DebugTone = 'label' | 'value' | 'dim';

interface DebugPart {
  text: string;
  className: string | null;
}

interface DebugField {
  className: string;
  parts: DebugPart[];
}

export interface DebugSection {
  title: string;
  fields: DebugField[];
}

const DETECTION_DEFAULTS = {} satisfies NonNullable<DebugStatePayload['detection']>;

function part(text: string, tone: DebugTone | null = null): DebugPart {
  return { text, className: tone && `debug-${tone}` };
}

function fieldOf(...parts: DebugPart[]): DebugField {
  return { className: 'debug-field', parts };
}

function emptyField(text: string): DebugField {
  return { className: 'debug-field debug-dim', parts: [part(text)] };
}

function valueField(label: string, value: string): DebugField {
  return fieldOf(part(`${label}:`, 'label'), part(value, 'value'));
}

function formatTimestamp(timestampMs: number | undefined): string {
  return timestampMs ? clock.format(timestampMs, 'hour-minute-second') : '-';
}

function formatSeconds(durationMs: number | undefined): string {
  return `${(Number(durationMs || 0) / 1000).toFixed(1)}s`;
}

function countText(count: number | undefined): string {
  return String(Number(count) || 0);
}

function gateEvidence(decision: DecisionEntry): string {
  if (decision.decision === 'gated') {
    return decision.awaitingBackgroundTasks ? `(${countText(decision.active)} bg, monitoring)` : `(${countText(decision.active)} bg)`;
  }
  if (decision.decision === 'wait' || decision.decision === 'release') return `(quiet ${formatSeconds(decision.quietMs)})`;
  return '';
}

function monitoringParts(decision: DecisionEntry): DebugPart[] {
  const mode = decision.awaitingBackgroundTasks ? 'on' : 'off';
  return [part('monitoring →'), part(mode, 'label'), part(`(${countText(decision.active)} bg)`, 'dim')];
}

function signalParts(decision: DecisionEntry): DebugPart[] {
  const origin = [decision.signal, decision.source].filter(Boolean).join('/');
  if (decision.action === 'transition') return [part(`${origin} →`), part(decision.event || '', 'label')];
  if (decision.action === 'gate-held') return [part(`${origin} → held`), part(`(${countText(decision.active)} bg)`, 'dim')];
  return [part(`${origin} →`), part('no-op', 'dim')];
}

function gateParts(decision: DecisionEntry): DebugPart[] {
  const evidence = gateEvidence(decision);
  const repeats = Number(decision.repeats ?? 0);
  return [
    part('gate'),
    part(decision.decision || '?', 'label'),
    ...(evidence ? [part(evidence, 'dim')] : []),
    ...(repeats > 1 ? [part(`x${repeats}`, 'dim')] : []),
  ];
}

function notifyParts(decision: DecisionEntry): DebugPart[] {
  if (decision.category) return [part('notify'), part(decision.category, 'label'), part(': fired')];
  return [part(`notify ${decision.to || '?'}:`), part(`silent (${decision.reason || ''})`, 'dim')];
}

function decisionParts(decision: DecisionEntry): DebugPart[] {
  if (decision.kind === 'signal') return signalParts(decision);
  if (decision.kind === 'gate') return gateParts(decision);
  if (decision.kind === 'monitoring') return monitoringParts(decision);
  if (decision.kind === 'notify') return notifyParts(decision);
  if (decision.kind === 'notify-state') return [part(`notify ${decision.category || '?'}:`), part(`${decision.from || '?'} → ${decision.to || '?'}`, 'dim')];
  return [part(decision.kind || 'decision', 'dim')];
}

function transitionField(transition: TransitionEntry): DebugField {
  const { detail } = transition;
  const tag = [detail?.signal, detail?.source, detail?.deferred ? 'deferred' : null].filter(Boolean).join('/');
  return fieldOf(
    part(formatTimestamp(transition.timestamp), 'dim'),
    part(`${transition.from} → ${transition.to}`),
    part(transition.event, 'label'),
    ...(tag ? [part(tag, 'dim')] : []),
  );
}

function lastSignalText(detection: NonNullable<DebugStatePayload['detection']>): string {
  const { lastSignal } = detection;
  if (!lastSignal) return 'none';
  const confidence = lastSignal.confidence ? `/${lastSignal.confidence}` : '';
  return `${lastSignal.signal} (${lastSignal.source || '?'}${confidence})`;
}

function detectionFields(detection: NonNullable<DebugStatePayload['detection']>): DebugField[] {
  return [
    valueField('Last signal', lastSignalText(detection)),
    valueField('Hooks injected', detection.hooksInjected ? 'yes' : 'no'),
    valueField('Hook seen', detection.hookSeen ? 'yes' : 'no (degraded → title)'),
    valueField('Title state', `${detection.titleState?.lastKind || 'none'}${detection.titleState?.hasSeenSpinner ? ' · spun' : ''}`),
  ];
}

function agentFields(detection: NonNullable<DebugStatePayload['detection']>): DebugField[] {
  const { agents, gate } = detection;
  const gateText = gate ? `held ${formatSeconds(gate.heldForMs)} (seq ${countText(gate.seq)}, lastActivity ${countText(gate.lastActivitySeq)})` : 'none';
  return [
    valueField('Active', `${countText(agents?.active)} (counted ${countText(agents?.counted)}, declared ${countText(agents?.declared)})`),
    valueField('Idle', `${countText(agents?.idleNames)} names, ${countText(agents?.idleTasks)} tasks`),
    valueField('Gate', gateText),
  ];
}

function fieldsOr(fields: DebugField[], emptyText: string): DebugField[] {
  return fields.length > 0 ? fields : [emptyField(emptyText)];
}

export function debugSectionsOf(payload: DebugStatePayload): DebugSection[] {
  const detection = payload.detection ?? DETECTION_DEFAULTS;
  const decisions = Array.isArray(payload.decisions) ? payload.decisions : [];
  const currentState = payload.state === 'RUNNING' && payload.awaitingBackgroundTasks ? `${payload.state} (Monitoring)` : payload.state;
  return [
    { title: 'State', fields: [valueField('Current', currentState)] },
    { title: `Transitions (last ${payload.transitions.length})`, fields: fieldsOr(payload.transitions.map(transitionField), 'No transitions recorded') },
    { title: 'Detection', fields: detectionFields(detection) },
    { title: 'Agents', fields: agentFields(detection) },
    { title: `Decisions (last ${decisions.length})`, fields: fieldsOr(decisions.map((decision) => fieldOf(part(formatTimestamp(decision.ts), 'dim'), ...decisionParts(decision))), 'No decisions recorded') },
  ];
}
