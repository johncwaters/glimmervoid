import { z } from 'zod';
import {
  DisplayAnswerChoices,
  DisplayAnswerNote,
  DisplayElementId,
  DisplayLabel,
  DisplaySubmission,
  DisplayViewMove,
  DisplayPickerNote,
  DisplayPickerSelector,
  DisplayPickerTag,
  DisplayPickerTextSnippet,
  DisplayReplyIndex,
  DisplayReplyKind,
  SessionDisplayState,
  SessionDisplaysBySession,
} from '../session-displays.ts';
import { SessionDoc } from '../session.ts';
import { WireTraceRecord } from '../trace.ts';
import { requestId, sessionId, loose, looseCollection, looseMutatingReply, optionalError, opaqueObject, sessionDocPath } from './control-fields.ts';

export const inspectClientVariants = [
  loose('session-trace', {
    id: sessionId,
    requestId,
    after: z.number().int().nonnegative().default(0),
    endingAt: z.union([z.number().int().nonnegative(), z.literal('tail')]).optional(),
  }),
  loose('session-doc-read', { id: sessionId, path: sessionDocPath, requestId }),
  loose('session-doc-asset-read', { id: sessionId, path: sessionDocPath, src: sessionDocPath, requestId }),
  loose('session-doc-save', { id: sessionId, path: sessionDocPath, text: z.string(), baseHash: z.string().min(1), requestId }),
  loose('session-doc-open', { id: sessionId, path: sessionDocPath, requestId }),
  loose('session-display-check', { id: sessionId, requestId, elementId: DisplayElementId, itemId: DisplayElementId, label: DisplayLabel, isChecked: z.boolean() }),
  loose('session-display-close', { id: sessionId, shownAt: z.number().finite().nonnegative(), requestId }),
  loose('session-display-reopen', { id: sessionId, view: DisplayViewMove, requestId }),
  loose('session-display-pick-deliver', {
    id: sessionId,
    requestId,
    selector: DisplayPickerSelector,
    tag: DisplayPickerTag,
    textSnippet: DisplayPickerTextSnippet.optional(),
    note: DisplayPickerNote.optional(),
    submit: z.boolean(),
  }),
  loose('session-display-reply-deliver', {
    id: sessionId,
    requestId,
    kind: DisplayReplyKind,
    index: DisplayReplyIndex.optional(),
    label: DisplayLabel.optional(),
    note: DisplayPickerNote.optional(),
  }),
  loose('session-display-answer', {
    id: sessionId,
    requestId,
    elementId: DisplayElementId,
    choices: DisplayAnswerChoices.optional(),
    note: DisplayAnswerNote.optional(),
    submission: DisplaySubmission.optional(),
  }),
] as const;

export const inspectServerVariants = [
  loose('debug-state-response', { id: sessionId, payload: opaqueObject }),
  loose('session-trace-response', {
    id: sessionId,
    requestId,
    records: z.array(WireTraceRecord),
    start: z.number().int().nonnegative(),
    next: z.number().int().nonnegative(),
    reset: z.boolean(),
    path: z.string(),
  }),
  loose('session-trace-changed', { id: sessionId }),
  looseCollection('session-docs-changed', { id: sessionId, docs: z.array(SessionDoc) }),
  looseCollection('session-docs-snapshot', { sessions: z.record(z.string(), z.array(SessionDoc)) }),
  loose('session-doc-response', { requestId, id: sessionId, path: z.string(), ok: z.boolean(), text: z.string().optional(), hash: z.string().optional(), error: optionalError }),
  loose('session-doc-asset-response', { requestId, id: sessionId, path: z.string(), src: z.string(), ok: z.boolean(), mime: z.string().optional(), base64: z.string().optional(), error: optionalError }),
  looseMutatingReply('session-doc-open-result', { requestId, id: sessionId, path: z.string(), ok: z.boolean(), error: optionalError }),
  looseMutatingReply('session-doc-save-result', { requestId, id: sessionId, path: z.string(), ok: z.boolean(), hash: z.string().optional(), conflict: z.boolean().optional(), error: optionalError }),
  looseCollection('session-displays-changed', { id: sessionId, ...SessionDisplayState.shape }),
  looseMutatingReply('session-display-check-result', { requestId, id: sessionId, ok: z.boolean(), error: optionalError }),
  looseMutatingReply('session-display-close-result', { requestId, id: sessionId, ok: z.boolean(), error: optionalError }),
  looseMutatingReply('session-display-reopen-result', { requestId, id: sessionId, ok: z.boolean(), error: optionalError }),
  looseMutatingReply('session-display-pick-deliver-result', { requestId, id: sessionId, ok: z.boolean(), error: optionalError }),
  looseMutatingReply('session-display-reply-deliver-result', { requestId, id: sessionId, ok: z.boolean(), error: optionalError }),
  looseMutatingReply('session-display-answer-result', { requestId, id: sessionId, ok: z.boolean(), error: optionalError }),
  looseCollection('session-displays-snapshot', { sessions: SessionDisplaysBySession }),
] as const;
