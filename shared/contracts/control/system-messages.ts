import { z } from 'zod';
import { HomeRepository, LinkedMachine, SessionSummary } from '../machines.ts';
import { UpdateJournal } from '../update-journal.ts';
import { requestId, sessionId, loose, looseCollection, looseMutatingReply, optionalError, updateStatusShape, ClientErrorReport, ClientLogReport, DASHBOARD_TELEMETRY_EVENTS } from './control-fields.ts';

export const systemClientVariants = [
  loose('ping', { requestId }),
  loose('shutdown'),
  loose('restart-server'),
  loose('alert-seen', { id: sessionId }),
  loose('terminal-colors', { background: z.string().regex(/^#[0-9a-fA-F]{6}$/), foreground: z.string().regex(/^#[0-9a-fA-F]{6}$/) }),
  loose('request-telemetry-deletion', { requestId }),
  loose('machine-frame-path', { requestId, machineId: z.string().min(1) }),
  loose('wake-machine', { requestId, machineId: z.string().min(1) }),
  loose('update-check', { requestId }),
  loose('update-apply', { requestId }),
  loose('client-error', ClientErrorReport.shape),
  loose('client-log', ClientLogReport.shape),
  loose('dashboard-telemetry', { event: z.enum(DASHBOARD_TELEMETRY_EVENTS), properties: z.record(z.string(), z.unknown()) }),
] as const;

export const systemServerVariants = [
  looseCollection('update-status', updateStatusShape),
  looseCollection('update-progress', { journal: UpdateJournal }),
  looseMutatingReply('update-action-result', { requestId, ok: z.boolean(), error: optionalError }),
  loose('pong', { requestId }),
  loose('telemetry-deletion-result', { requestId, ok: z.boolean() }),
  loose('machine-frame-path-result', { requestId, machineId: z.string().optional(), ok: z.boolean(), path: z.string().optional(), error: optionalError }),
  loose('wake-machine-result', { requestId, machineId: z.string().optional(), ok: z.boolean(), error: optionalError }),
  looseCollection('client-trust', { trust: z.enum(['local', 'remote']) }),
  looseCollection('machines-snapshot', { homeRepositories: z.array(HomeRepository), machines: z.array(z.object({ machine: LinkedMachine, sessions: z.array(SessionSummary) })) }),
  looseCollection('machine-changed', { machine: LinkedMachine, changed: z.array(SessionSummary), removedIds: z.array(z.string()) }),
  looseCollection('home-repositories', { homeRepositories: z.array(HomeRepository) }),
  looseCollection('machine-removed', { id: z.string() }),
  loose('shutting-down'),
  loose('restarting'),
  loose('star-hint'),
] as const;
