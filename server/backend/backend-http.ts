import { mountPackPreviewRoutes } from '../packs/pack-preview-server.ts';
import type { BoardPackPreviews } from '../packs/pack-preview-server.ts';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import type { RequestListener } from 'node:http';
import type { Socket } from 'node:net';
import path from 'node:path';
import { pipeline } from 'node:stream';
import { mountPreviewProxy } from '../preview-proxy.ts';
import express from 'express';
import type { Express, Request, RequestHandler, Response } from 'express';
import { HOOK_EVENTS } from '../../detection/settings-injector.ts';
import { sendRefusal } from '../remote-auth.ts';
import { CONVERSATION_TOOL_RESULT_HOOK_EVENT } from '../../shared/contracts/session.ts';
import { CONTROL_TOKEN_ROUTE, LINK_PREVIEW_ROUTE, PAGE_TOKEN_HEADER } from '../../shared/contracts/machines.ts';
import { HELD_HOOK_ROUTES, isHeldHookRoute } from '../../shared/contracts/held-hook-routes.ts';
import { holdOpenerFor } from '../core/held-hook-dispatch-core.ts';
import { sparseBoardReply, WHITEBOARD_LIMITS } from '../../shared/contracts/whiteboard.ts';
import type { Session } from '../../session/sessions.ts';
import { UNHEARD_HOOK_HEADER } from '../../session/core/hook-relay-core.ts';
import { inTurnNoticeReplyFor, mergeHookAgentReplies, refocusReplyFor, toolHookContextReplyOf } from '../../session/core/refocus-core.ts';
import { getAdapter } from '../../session/adapters/index.ts';
import type { PromptTurn, RefocusContext } from '../../session/core/refocus-core.ts';
import type { ToolHookContextResponse, UserPromptSubmitHookResponse } from '../../shared/contracts/refocus.ts';
import { RESUME_NOTE_HOOK_EVENT } from '../../shared/contracts/refocus.ts';
import type { AgentApiPort } from '../agent-api-wiring.ts';
import type { PrFlowsWiring } from '../github/pr-flows-wiring.ts';
import { classifyHeavyCommand } from '../spawn-gate.ts';
import type { HeavyCommandGate } from '../spawn-gate.ts';
import { PR_ACTION_REPORT_BODY_CAP_BYTES, PR_ACTION_REPORT_ROUTE, PrActionReportBody } from '../../shared/contracts/pr-flows.ts';
import { mountAgentMcp } from '../../mcp/server.ts';
import { decideAgentRequest, REFUSAL_REASON, REFUSAL_STATUS } from '../core/agent-api-core.ts';
import { GIT_CREDENTIAL_BODY_CAP_BYTES, GIT_CREDENTIAL_PATH_PREFIX, GitCredentialRequest, SSH_SIGN_BODY_CAP_BYTES, SshSignRequest } from '../../shared/contracts/session.ts';
import type { GitCredentialReply } from '../../shared/contracts/session.ts';
import type { GithubUserGrant } from '../../shared/contracts/watcher-link.ts';
import { DISPLAY_ELEMENT_PICKER_SCRIPT } from '../core/display-element-picker-core.ts';
import { DISPLAY_REQUEST_MAX_BYTES } from '../../shared/contracts/session-displays.ts';
import { decideHostAllowed } from '../core/host-policy.ts';
import { errorMessage } from '../../shared/text.ts';
import { isSignableGitObject, parseSshPublicKey } from '../core/ssh-signing-core.ts';
import type { SshSigner } from '../ssh-signing.ts';
import { decideOpenExternalRequest, OPEN_EXTERNAL_BODY_CAP_BYTES } from '../core/open-external-core.ts';
import { offsetAfterPagePrelude } from '../core/shown-files-core.ts';
import { decideLinkPreviewRequest } from '../core/link-preview-core.ts';
import type { LinkPreviewFetcher } from '../link-preview-fetcher.ts';
import { decideOriginAllowed } from '../core/origin-policy.ts';
import { classifyRequestOrigin } from '../core/request-trust.ts';
import type { DeviceFrameAuth } from '../frame-viewer-auth.ts';
import type { HostUrlOpener } from '../host-url-opener.ts';
import type { OutcomeRecorder } from '../../shared/outcome-names.ts';
import { glimmervoidHomeDir } from '../config-store.ts';
import { decideByteRange, resolveCustomSoundsDir } from '../core/custom-sounds-core.ts';
import { mountCustomSoundRoutes } from '../custom-sounds-routes.ts';
import { sessionUploadsDirectory } from '../uploads-wiring.ts';
import { clientDir } from '../runtime-paths.ts';
import type { WhiteboardAssetStore } from '../whiteboard/whiteboard-assets.ts';
import type { WhiteboardLayouts } from '../whiteboard/whiteboard-wiring.ts';
import { ASSET_INPUT_CAP_BYTES } from '../whiteboard/whiteboard-assets.ts';
import { BOARD_PAGE_INLINE_BUDGET_BYTES, pageWithInlinedMembers } from '../whiteboard/page-bundle.ts';
import { BOARD_PAGE_ARROW_KEYS, BOARD_PAGE_ARROW_MESSAGE, BOARD_PAGE_CONTENT_HEIGHT_MESSAGE, BOARD_PAGE_CONTENT_WIDTH_MESSAGE, BOARD_PAGE_ESCAPE_MESSAGE, BOARD_PAGE_PANE_QUERY, BOARD_PAGE_FEED_MESSAGE, BOARD_PAGE_GESTURE_MESSAGE, BOARD_PAGE_PARAMS_MESSAGE, BOARD_PAGE_SCROLL_MESSAGE, BOARD_PAGE_SCROLLED_MESSAGE, BOARD_PAGE_THEME_MESSAGE, BOARD_PAGE_ZOOMED_MESSAGE, BOARD_MIDDLE_MOUSE_BUTTON, BOARD_MEDIA_MOUSE_PAN_BUTTONS, BOARD_MEDIA_MOUSE_PAN_BUTTONS_MASK, BOARD_PRIMARY_MOUSE_BUTTON, WHITEBOARD_ASSET_ROUTE, BOARD_PAGE_ENTRY_PATH, BOARD_PAGE_SAVED_NAME_QUERY, savableFileName } from '../../shared/contracts/whiteboard.ts';
import { buildUploadFilename, decideUploadType, exceedsUploadCap, imageMimeForUploadFilename, isSafePathSegment } from '../core/upload-core.ts';
import { declaredContentLength, decodeHeaderText, parseJsonBody, readCappedBody, readCappedBodyOrDrainHead, readCappedBytes } from '../http-body.ts';
import { decideSpeechRequest, isSpeechWav, speechLanguageOf } from '../speech/core/speech-engine-core.ts';
import { SPEECH_INSTALL_ROUTE, SPEECH_LANGUAGE_HEADER, SPEECH_PHRASE_CAP_BYTES, SPEECH_STATUS_ROUTE, SPEECH_TRANSCRIBE_ROUTE } from '../../shared/contracts/speech.ts';
import type { SpeechEngineStatus, SpeechTranscribeReply } from '../../shared/contracts/speech.ts';
import { UPLOAD_FAILURE_REPLIES, UPLOAD_OVER_CAP_ERROR, receiveUpload, streamRequestToFile } from './http/backend-http-uploads.ts';
import { mountFrameOpenRoute, mountKeyedFrameRoutes } from './http/backend-http-frames.ts';
import type { PackFileSource } from './http/backend-http-frames.ts';
import { serveClientDir } from './http/backend-http-static.ts';
import { HOOK_BODY_CAP_BYTES, LONG_TEXT_HOOK_BODY_CAP_BYTES, SILENT_OVERSIZE_HOOK_EVENTS, hookBodyCapBytes } from '../../shared/hook-oversize-core.ts';
import { clock } from '../../shared/clock.ts';

const AGENT_OVERSIZE_DRAIN_BYTES = 4 * 1024 * 1024;
const AGENT_BODY_CAP_BYTES_BY_VERB: ReadonlyMap<string, number> = new Map([['whiteboard', WHITEBOARD_LIMITS.putBytes + HOOK_BODY_CAP_BYTES], ['display', DISPLAY_REQUEST_MAX_BYTES + HOOK_BODY_CAP_BYTES]]);
const UNNAMED_HOOK_EVENT = 'an unknown event';
const KNOWN_HOOK_EVENTS: ReadonlySet<string> = new Set([
  ...HOOK_EVENTS.map((event) => event.toLowerCase()),
  'agentstate',
  'pretooluse',
  'posttooluse',
  'posttoolusefailure',
  'statusline',
  ...HELD_HOOK_ROUTES.map(({ route }) => route),
  CONVERSATION_TOOL_RESULT_HOOK_EVENT,
  RESUME_NOTE_HOOK_EVENT,
]);

function knownHookEventName(event: string): string {
  const name = event.toLowerCase();
  return KNOWN_HOOK_EVENTS.has(name) ? name : UNNAMED_HOOK_EVENT;
}

const agentIngressSocketConnections = new WeakSet<Socket>();

function isLoopbackRequest(req: Request): boolean {
  if (agentIngressSocketConnections.has(req.socket)) return true;
  const ip = req.socket.remoteAddress || '';
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

function presentedToken(req: Request): string | null {
  const queryToken = req.query?.t;
  if (typeof queryToken === 'string' && queryToken) return queryToken;
  return (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || null;
}

interface HookRouterOutput {
  status: number;
  reason: string;
}

type StartCliSessionInput = {
  project: string;
  prompt: string;
  name?: string;
  agent?: string;
};

type StartCliSessionOutcome = { ok: true; sessionId: string } | { ok: false; error: string };
type StartCliSession = (input: StartCliSessionInput) => Promise<StartCliSessionOutcome>;

interface BackendHttpDependencies {
  staticDir: string | null;
  customSoundsDir?: string;
  remote: { allowedOrigins: string[] };
  remoteAuth: ({ httpMiddleware: RequestHandler; mountPairRoutes: (app: Express) => void } & Partial<DeviceFrameAuth>) | null;
  allowedHosts: string[];
  listenerPortsFor: (socket: { localPort?: number | null } | null) => number[];
  pageToken: string;
  remoteListenerPort?: () => number | null;
  tokenMatches?: (presented: unknown) => boolean;
  openUrlOnHost?: HostUrlOpener;
  startCliSession?: StartCliSession;
  machines?: Pick<import('../machines/machine-wiring.ts').MachineWiring, 'frames' | 'mountRoutes' | 'mountPreAuthRoutes'>;
  isLinkPreviewEnabled?: () => boolean;
  fetchLinkPreview?: LinkPreviewFetcher;
  speech?: SpeechService;
  hookRouter: {
    handle: (input: Record<string, unknown>) => HookRouterOutput;
    enrich?: (input: { glimmervoidId: string; event: string; token: string | null; payload: Record<string, unknown> }) => Promise<Record<string, unknown>>;
  };
  getSession: (id: string) => Session | null;
  getUsage: () => { ingestStatusline: (payload: object, glimmervoidId: string) => void };
  refocusContextFor?: (glimmervoidId: string) => RefocusContext;
  takePromptSupervision?: (glimmervoidId: string, turn: PromptTurn) => UserPromptSubmitHookResponse | null;
  getAgentApi?: () => AgentApiPort | null;
  getPackFile?: PackFileSource;
  packPreviews?: BoardPackPreviews;
  frameSecret?: Buffer;
  getWhiteboardAssets?: () => WhiteboardAssetStore | null;
  getWhiteboardLayouts?: () => WhiteboardLayouts | null;
  getPrActionReports?: () => Pick<PrFlowsWiring, 'acceptPrActionReport'> | null;
  sshSigner?: Pick<SshSigner, 'sign'> | null;
  githubUserCredential?: () => Promise<GithubUserGrant | null>;
  recordOutcome?: OutcomeRecorder;
  isPlanGateOn?: () => boolean;
  heavyCommandGate?: HeavyCommandGate;
  heavyPreToolHoldMs?: number;
  isPreviewShown?: (sessionId: string, port: number) => boolean;
  logger?: Pick<Console, 'warn'>;
}

function isStatuslineEvent(event: unknown): boolean {
  const normalized = String(event || '').toLowerCase();
  return normalized === 'statusline' || normalized === 'agentstate';
}

function refuseAgentRequest(res: Response): void {
  res.status(REFUSAL_STATUS).json({ ok: false, error: REFUSAL_REASON });
}

function answerAgentVerb({ res, agentApi, session, verb, payload }: {
  res: Response;
  agentApi: AgentApiPort;
  session: Session;
  verb: string;
  payload: Record<string, unknown>;
}): void {
  void agentApi.handle(session, verb, payload).then(
    (reply) => { res.status(reply.status).json(sparseBoardReply(reply.body)); },
    () => { res.status(500).json({ ok: false, error: 'could not answer the request' }); },
  );
}

const HOST_OPEN_FAILURE_STATUS = { 'unsupported-platform': 501, 'spawn-failed': 502 } as const;
const START_SESSION_BODY_CAP_BYTES = 32 * 1024;
const START_SESSION_PROMPT_MAX_CHARS = 4000;
const START_SESSION_PROJECT_MAX_CHARS = 4096;

function parseStartSessionInput(parsed: Record<string, unknown>): { ok: true; input: StartCliSessionInput } | { ok: false; error: string } {
  const project = typeof parsed.project === 'string' ? parsed.project.trim() : '';
  if (project.length === 0) return { ok: false, error: 'project is required' };
  if (project.length > START_SESSION_PROJECT_MAX_CHARS) return { ok: false, error: `project must be ${START_SESSION_PROJECT_MAX_CHARS} characters or fewer` };
  if (typeof parsed.prompt !== 'string') return { ok: false, error: 'prompt is required' };
  const prompt = parsed.prompt.trim();
  if (prompt.length === 0) return { ok: false, error: 'prompt is required' };
  if (parsed.prompt.length > START_SESSION_PROMPT_MAX_CHARS) return { ok: false, error: `prompt must be ${START_SESSION_PROMPT_MAX_CHARS} characters or fewer` };
  if (parsed.name !== undefined && typeof parsed.name !== 'string') return { ok: false, error: 'name must be a string' };
  if (parsed.agent !== undefined && typeof parsed.agent !== 'string') return { ok: false, error: 'agent must be a string' };
  const name = typeof parsed.name === 'string' ? parsed.name.trim() : '';
  const agent = typeof parsed.agent === 'string' ? parsed.agent.trim() : '';
  return {
    ok: true,
    input: {
      project,
      prompt,
      ...(name.length > 0 ? { name } : {}),
      ...(agent.length > 0 ? { agent } : {}),
    },
  };
}

type LocalCallerGuard = Pick<SpeechRouteGuard, 'remoteListenerPort' | 'listenerPortsFor' | 'tokenMatches'>;

function localCliRefusal(request: Request, { remoteListenerPort, listenerPortsFor, tokenMatches }: LocalCallerGuard): string | null {
  const trust = classifyRequestOrigin({ localPort: request.socket.localPort, remoteListenerPort: remoteListenerPort() });
  if (!isLoopbackRequest(request) || trust !== 'local') return 'loopback only';
  if (!decideOriginAllowed(request.headers.origin, [], { listenerPorts: listenerPortsFor(request.socket), requireOrigin: false })) return 'origin not allowed';
  return tokenMatches(request.headers[PAGE_TOKEN_HEADER]) ? null : 'page token required';
}

function answerStartSession({ request, response, callerGuard, startCliSession, logger }: {
  request: Request;
  response: Response;
  callerGuard: LocalCallerGuard;
  startCliSession: StartCliSession | null;
  logger: Pick<Console, 'warn'>;
}): void {
  const declaredBytes = declaredContentLength(request);
  if (declaredBytes !== null && declaredBytes > START_SESSION_BODY_CAP_BYTES) {
    request.resume();
    response.status(413).json({ ok: false, error: 'start-session request is too large' });
    return;
  }
  const overCap = (receivedBytes: string) => {
    logger.warn(`[start-session] a ${receivedBytes} byte body is over the ${START_SESSION_BODY_CAP_BYTES} byte cap and was refused`);
  };
  void readCappedBody(request, START_SESSION_BODY_CAP_BYTES, overCap).then(async (body) => {
    if (body === null) return;
    const refusal = localCliRefusal(request, callerGuard);
    if (refusal !== null) {
      response.status(403).json({ ok: false, error: refusal });
      return;
    }
    const validated = parseStartSessionInput(parseJsonBody(body));
    if (!validated.ok) {
      response.status(400).json({ ok: false, error: validated.error });
      return;
    }
    if (!startCliSession) {
      response.status(503).json({ ok: false, error: 'Glimmervoid is still starting up' });
      return;
    }
    const outcome = await startCliSession(validated.input).catch((error: unknown): StartCliSessionOutcome => ({
      ok: false,
      error: errorMessage(error),
    }));
    if (!outcome.ok) {
      response.status(400).json({ ok: false, error: outcome.error });
      return;
    }
    response.status(200).json({ ok: true, sessionId: outcome.sessionId });
  });
}

function answerOpenExternal({ req, res, remoteListenerPort, listenerPortsFor, tokenMatches, openUrlOnHost, logger }: {
  req: Request;
  res: Response;
  remoteListenerPort: () => number | null;
  listenerPortsFor: BackendHttpDependencies['listenerPortsFor'];
  tokenMatches: (presented: unknown) => boolean;
  openUrlOnHost: HostUrlOpener;
  logger: Pick<Console, 'warn'>;
}): void {
  void readCappedBody(req, OPEN_EXTERNAL_BODY_CAP_BYTES, () => {}).then(async (body) => {
    if (body === null) return;
    const verdict = decideOpenExternalRequest({
      isLoopback: isLoopbackRequest(req),
      trust: classifyRequestOrigin({ localPort: req.socket.localPort, remoteListenerPort: remoteListenerPort() }),
      origin: req.headers.origin,
      listenerPorts: listenerPortsFor(req.socket),
      tokenOk: tokenMatches(req.headers[PAGE_TOKEN_HEADER]),
      requestedUrl: parseJsonBody(body).url,
    });
    if (!verdict.ok) {
      res.status(verdict.status).json({ ok: false, error: verdict.error });
      return;
    }
    const outcome = await openUrlOnHost(verdict.url);
    if (outcome === 'opened') {
      res.status(204).end();
      return;
    }
    logger.warn(`[open-external] could not open a link on the host: ${outcome}`);
    res.status(HOST_OPEN_FAILURE_STATUS[outcome]).json({ ok: false, error: outcome });
  });
}

function answerLinkPreview({ req, res, remoteListenerPort, listenerPortsFor, tokenMatches, isLinkPreviewEnabled, fetchLinkPreview }: LocalCallerGuard & {
  req: Request;
  res: Response;
  isLinkPreviewEnabled: () => boolean;
  fetchLinkPreview: LinkPreviewFetcher;
}): void {
  void readCappedBody(req, OPEN_EXTERNAL_BODY_CAP_BYTES, () => {}).then(async (body) => {
    if (body === null) return;
    const verdict = decideLinkPreviewRequest({
      isLoopback: isLoopbackRequest(req),
      trust: classifyRequestOrigin({ localPort: req.socket.localPort, remoteListenerPort: remoteListenerPort() }),
      origin: req.headers.origin,
      listenerPorts: listenerPortsFor(req.socket),
      tokenOk: tokenMatches(req.headers[PAGE_TOKEN_HEADER]),
      requestedUrl: parseJsonBody(body).url,
      isEnabled: isLinkPreviewEnabled(),
    });
    if (!verdict.ok) {
      res.status(verdict.status).json({ ok: false, error: verdict.error });
      return;
    }
    const preview = await fetchLinkPreview(verdict.url);
    res.setHeader('Cache-Control', 'no-store');
    res.json(preview);
  });
}

interface SpeechService {
  transcribe(wav: Uint8Array, language: string): Promise<SpeechTranscribeReply>;
  readStatus(): Promise<SpeechEngineStatus>;
  startInstall(): Promise<SpeechEngineStatus>;
}

const NO_SPEECH_STATUS: SpeechEngineStatus = { phase: 'missing', part: null, receivedBytes: 0, totalBytes: 0, trouble: null };
const NO_SPEECH_SERVICE: SpeechService = {
  transcribe: async () => ({ trouble: 'not-installed' }),
  readStatus: async () => NO_SPEECH_STATUS,
  startInstall: async () => NO_SPEECH_STATUS,
};

interface SpeechRouteGuard {
  allowedOrigins: string[];
  remoteListenerPort: () => number | null;
  listenerPortsFor: BackendHttpDependencies['listenerPortsFor'];
  tokenMatches: (presented: unknown) => boolean;
}

function isSpeechRequestRefused(request: Request, response: Response, { allowedOrigins, remoteListenerPort, listenerPortsFor, tokenMatches }: SpeechRouteGuard): boolean {
  const verdict = decideSpeechRequest({
    trust: classifyRequestOrigin({ localPort: request.socket.localPort, remoteListenerPort: remoteListenerPort() }),
    origin: request.headers.origin,
    allowedOrigins,
    listenerPorts: listenerPortsFor(request.socket),
    isTokenOk: tokenMatches(request.headers[PAGE_TOKEN_HEADER]),
  });
  if (verdict.ok) return false;
  response.status(verdict.status).json({ ok: false, error: verdict.error });
  request.resume();
  return true;
}

function answerSpeechTranscribe(request: Request, response: Response, speech: SpeechService): void {
  const answer = (reply: SpeechTranscribeReply) => {
    response.setHeader('Cache-Control', 'no-store');
    response.json(reply);
  };
  void readCappedBytes(request, SPEECH_PHRASE_CAP_BYTES, () => { response.status(413).json({ ok: false, error: 'phrase too long' }); }).then(async (wav) => {
    if (wav === null) return;
    if (!isSpeechWav(wav)) {
      answer({ trouble: 'bad-audio' });
      return;
    }
    answer(await speech.transcribe(wav, speechLanguageOf(request.headers[SPEECH_LANGUAGE_HEADER])));
  });
}

function answerSpeechStatus(request: Request, response: Response, readStatus: () => Promise<SpeechEngineStatus>): void {
  request.resume();
  void readStatus().then((status) => {
    response.setHeader('Cache-Control', 'no-store');
    response.json(status);
  });
}

type AgentIngressDependencies = Pick<BackendHttpDependencies,
  'allowedHosts' | 'hookRouter' | 'getSession' | 'getUsage' | 'refocusContextFor' | 'takePromptSupervision' | 'getAgentApi' | 'getWhiteboardAssets' | 'getWhiteboardLayouts' | 'getPrActionReports' | 'sshSigner' | 'githubUserCredential' | 'recordOutcome' | 'isPlanGateOn' | 'heavyCommandGate' | 'heavyPreToolHoldMs' | 'logger'>;

const BOARD_PAGE_SANDBOX_POLICY = 'sandbox allow-scripts allow-popups allow-modals allow-forms';
const BOARD_MEDIA_SANDBOX_POLICY = "default-src 'none'; sandbox";
const DASHBOARD_FRAME_POLICY = "frame-src 'self' blob: data:";
const BOARD_PAGE_INPUT_REPORTER = Buffer.from(`<script>(function(later,dashboard,root){
var gestureType=${JSON.stringify(BOARD_PAGE_GESTURE_MESSAGE)},zoomState="fit",pinch=null,press=null,mouseDrag=null,endedMouseDrag=null,lastTap=null,lastTouchAt=-Infinity;
function post(gesture){gesture.type=gestureType;dashboard.postMessage(gesture,"*")}
function fingers(touches){var a=touches[0],b=touches[1];return{distance:Math.hypot(a.screenX-b.screenX,a.screenY-b.screenY),screenX:(a.screenX+b.screenX)/2,screenY:(a.screenY+b.screenY)/2,centerX:(a.clientX+b.clientX)/2,centerY:(a.clientY+b.clientY)/2}}
function holdTouches(){root.style.touchAction=zoomState==="zoomed"?"none":"pan-x pan-y"}
holdTouches();
function ownsArrows(target){return Boolean(target&&(target.isContentEditable||/^(INPUT|TEXTAREA|SELECT|VIDEO|AUDIO)$/.test(target.tagName)))}
function scrollsToward(element,key){var isRoot=element===document.scrollingElement,style=getComputedStyle(element),overflow=key==="ArrowUp"||key==="ArrowDown"?style.overflowY:style.overflowX;if(overflow==="hidden"||(!isRoot&&!/auto|scroll/.test(overflow)))return false;if(key==="ArrowDown")return element.scrollTop+element.clientHeight<element.scrollHeight-1;if(key==="ArrowUp")return element.scrollTop>0;if(key==="ArrowRight")return element.scrollLeft+element.clientWidth<element.scrollWidth-1;return element.scrollLeft>0}
function canScrollToward(path,key){return path.some(function(node){return node.nodeType===1&&scrollsToward(node,key)})||Boolean(document.scrollingElement&&scrollsToward(document.scrollingElement,key))}
addEventListener("keydown",function(event){var key=event.key;if(key==="Escape"){later(function(){if(!event.defaultPrevented)dashboard.postMessage(${JSON.stringify(BOARD_PAGE_ESCAPE_MESSAGE)},"*")});return}if(${JSON.stringify(BOARD_PAGE_ARROW_KEYS)}.indexOf(key)<0||event.altKey||event.ctrlKey||event.metaKey||event.shiftKey||ownsArrows(event.composedPath()[0])||canScrollToward(event.composedPath(),key))return;later(function(){if(!event.defaultPrevented)dashboard.postMessage({type:${JSON.stringify(BOARD_PAGE_ARROW_MESSAGE)},key:key},"*")})},true);
addEventListener("message",function(event){var data=event.data;if(event.source!==dashboard||!data||data.type!==${JSON.stringify(BOARD_PAGE_ZOOMED_MESSAGE)})return;zoomState=data.isZoomed===true?"zoomed":"fit";holdTouches()});
function scrollerToward(path,key){for(var index=0;index<path.length;index++){if(path[index].nodeType===1&&scrollsToward(path[index],key))return path[index]}var root=document.scrollingElement;return root&&scrollsToward(root,key)?root:null}
function scrollAxis(path,delta,forwardKey,backKey,isVertical){if(delta===0)return false;var scroller=scrollerToward(path,delta>0?forwardKey:backKey);if(!scroller)return false;scroller.scrollBy({left:isVertical?0:delta,top:isVertical?delta:0,behavior:"instant"});return true}
addEventListener("message",function(event){var data=event.data;if(event.source!==dashboard||!data||data.type!==${JSON.stringify(BOARD_PAGE_SCROLL_MESSAGE)})return;var path=[],node=document.elementFromPoint(data.pageX,data.pageY);while(node){path.push(node);node=node.parentNode||node.host}var scrolledVertically=scrollAxis(path,data.deltaY,"ArrowDown","ArrowUp",true),scrolledHorizontally=scrollAxis(path,data.deltaX,"ArrowRight","ArrowLeft",false);dashboard.postMessage({type:${JSON.stringify(BOARD_PAGE_SCROLLED_MESSAGE)},hasScrolled:scrolledVertically||scrolledHorizontally},"*")});
addEventListener("touchstart",function(event){lastTouchAt=performance.now();if(event.touches.length===2){pinch=fingers(event.touches);press=null;return}if(event.touches.length!==1)return;var touch=event.touches[0];press={screenX:touch.screenX,screenY:touch.screenY,clientX:touch.clientX,clientY:touch.clientY,startX:touch.screenX,startY:touch.screenY,travel:0}},{capture:true,passive:true});
addEventListener("touchmove",function(event){if(event.touches.length===2&&pinch){event.preventDefault();var next=fingers(event.touches);if(pinch.distance>0&&next.distance>0)post({gesture:"pinch",centerX:next.centerX,centerY:next.centerY,scaleFactor:next.distance/pinch.distance});post({gesture:"pan",deltaX:next.screenX-pinch.screenX,deltaY:next.screenY-pinch.screenY});pinch=next;return}if(event.touches.length!==1||!press)return;var touch=event.touches[0];press.travel=Math.max(press.travel,Math.hypot(touch.screenX-press.startX,touch.screenY-press.startY));if(zoomState!=="zoomed")return;event.preventDefault();post({gesture:"pan",deltaX:touch.screenX-press.screenX,deltaY:touch.screenY-press.screenY});press.screenX=touch.screenX;press.screenY=touch.screenY},{capture:true,passive:false});
addEventListener("touchend",function(event){lastTouchAt=performance.now();if(event.touches.length<2)pinch=null;if(event.touches.length!==0||!press)return;var tapped=press;press=null;if(tapped.travel>6)return;var now=performance.now();if(lastTap&&now-lastTap.at<300&&Math.hypot(tapped.startX-lastTap.screenX,tapped.startY-lastTap.screenY)<30){lastTap=null;post({gesture:"doubleTap",centerX:tapped.clientX,centerY:tapped.clientY});return}lastTap={at:now,screenX:tapped.startX,screenY:tapped.startY}},true);
addEventListener("touchcancel",function(){pinch=null;press=null},true);
var widthReportPending=false;
function reportWidth(){widthReportPending=false;var scrollbarWidth=innerWidth-root.clientWidth;dashboard.postMessage({type:${JSON.stringify(BOARD_PAGE_CONTENT_WIDTH_MESSAGE)},contentWidth:root.scrollWidth+scrollbarWidth,layoutWidth:innerWidth},"*")}
function scheduleWidthReport(){if(widthReportPending)return;widthReportPending=true;requestAnimationFrame(reportWidth)}
var contentChanges={subtree:true,childList:true,characterData:true,attributes:true},contentWatcher=new MutationObserver(scheduleWidthReport),attachShadow=Element.prototype.attachShadow;
contentWatcher.observe(root,contentChanges);
Element.prototype.attachShadow=function(init){var shadow=attachShadow.call(this,init);contentWatcher.observe(shadow,contentChanges);return shadow};
addEventListener("load",function(){var watcher=new ResizeObserver(scheduleWidthReport);watcher.observe(root);if(document.body)watcher.observe(document.body)});
addEventListener("gesturestart",function(event){event.preventDefault()},true);
addEventListener("mousedown",function(event){if(${JSON.stringify(BOARD_MEDIA_MOUSE_PAN_BUTTONS)}.indexOf(event.button)<0||(event.button===${BOARD_PRIMARY_MOUSE_BUTTON}&&zoomState!=="zoomed")||performance.now()-lastTouchAt<800)return;event.preventDefault();endedMouseDrag=null;mouseDrag={button:event.button,screenX:event.screenX,screenY:event.screenY,travel:0}},true);
addEventListener("mousemove",function(event){if(!mouseDrag)return;if((event.buttons&${BOARD_MEDIA_MOUSE_PAN_BUTTONS_MASK})===0||(mouseDrag.button===${BOARD_PRIMARY_MOUSE_BUTTON}&&zoomState!=="zoomed")){mouseDrag=null;return}event.preventDefault();var deltaX=event.screenX-mouseDrag.screenX,deltaY=event.screenY-mouseDrag.screenY;post({gesture:"pan",deltaX:deltaX,deltaY:deltaY});mouseDrag={button:mouseDrag.button,screenX:event.screenX,screenY:event.screenY,travel:mouseDrag.travel+Math.hypot(deltaX,deltaY)}},true);
addEventListener("mouseup",function(){endedMouseDrag=mouseDrag;mouseDrag=null},true);
addEventListener("auxclick",function(event){if(event.button!==${BOARD_MIDDLE_MOUSE_BUTTON}||!endedMouseDrag||endedMouseDrag.travel===0)return;endedMouseDrag=null;event.preventDefault();event.stopPropagation()},true);
addEventListener("contextmenu",function(event){event.preventDefault()},true);
addEventListener("message",function(event){var data=event.data,source=event.source;if(!source||source===dashboard||source.parent!==window||!data||data.type!==gestureType||data.gesture!=="pan")return;post({gesture:"pan",deltaX:data.deltaX,deltaY:data.deltaY})});
addEventListener("wheel",function(event){var isZoom=event.ctrlKey||event.metaKey;if(!isZoom&&zoomState!=="zoomed")return;event.preventDefault();post({gesture:"wheel",centerX:event.clientX,centerY:event.clientY,deltaX:event.deltaX,deltaY:event.deltaY,deltaMode:event.deltaMode,isZoom:isZoom})},{capture:true,passive:false});
})(setTimeout,parent,document.documentElement)</script>`.replaceAll('\n', ''));
const BOARD_PAGE_BASE_STYLE = Buffer.from('<style>@layer{:where(html){color-scheme:light dark;background:var(--glimmervoid-page-background,var(--glimmervoid-background,#15131b));color:var(--glimmervoid-text,#e8e5ef);font:16px/1.5 system-ui,sans-serif}:where(body){margin:0;padding:24px}:where(a){color:var(--glimmervoid-accent,#a78bfa)}:where(h1,h2,h3,h4){line-height:1.2;margin:0 0 .5em}:where(button,input,select,textarea){font:inherit;color:inherit}:where(button){background:var(--glimmervoid-accent,#a78bfa);color:var(--glimmervoid-background,#15131b);border:0;border-radius:5px;padding:6px 14px;cursor:pointer}:where(input,select,textarea){background:transparent;border:1px solid var(--glimmervoid-line,#3b3549);border-radius:5px;padding:4px 8px}:where(hr){border:0;border-top:1px solid var(--glimmervoid-line,#3b3549)}:where(code,pre){font-family:ui-monospace,monospace}:where(h1){font-size:2em}:where(h2){font-size:1.5em}:where(h3){font-size:1.2em}:where(p,ul,ol,table,pre,blockquote,figure){margin:0 0 1em}:where(ul,ol){padding-left:1.4em}:where(li){margin:.25em 0}:where(li)::marker{color:var(--glimmervoid-accent,#a78bfa)}:where(table){border-collapse:collapse;font-variant-numeric:tabular-nums}:where(th,td){padding:6px 12px;border-bottom:1px solid var(--glimmervoid-line,#3b3549);text-align:left;vertical-align:top}:where(th){font-weight:600;border-bottom-width:2px}:where(:not(pre)>code){padding:1px 5px;border-radius:4px;background:color-mix(in srgb,var(--glimmervoid-line,#3b3549) 55%,transparent)}:where(pre){padding:12px 14px;border-radius:6px;border:1px solid var(--glimmervoid-line,#3b3549);overflow:auto}:where(blockquote){padding-left:14px;border-left:3px solid var(--glimmervoid-accent,#a78bfa)}:where(img,video){max-width:100%;height:auto}}</style>');
const BOARD_PAGE_PARAMS_BRIDGE = Buffer.from(`<script>(function(root,dashboard){addEventListener("message",function(event){var data=event.data;if(event.source!==dashboard||!data)return;if(data.type===${JSON.stringify(BOARD_PAGE_THEME_MESSAGE)}){for(var name in data.colors)root.style.setProperty("--glimmervoid-"+name,data.colors[name]);return}if(data.type===${JSON.stringify(BOARD_PAGE_PARAMS_MESSAGE)}){window.glimmervoidParams=data.values;dispatchEvent(new CustomEvent("glimmervoid:params",{detail:data.values}));return}if(data.type===${JSON.stringify(BOARD_PAGE_FEED_MESSAGE)}){window.glimmervoidFeed=data;dispatchEvent(new CustomEvent("glimmervoid:feed",{detail:data}))}})})(document.documentElement,parent)</script>`);
async function pagePreludeOffsetOf(pagePath: string): Promise<number> {
  const page = await fsp.open(pagePath, 'r');
  try {
    return await offsetAfterPagePrelude(async (position, byteCount) => {
      const window = Buffer.alloc(byteCount);
      const { bytesRead } = await page.read(window, 0, byteCount, position);
      return window.subarray(0, bytesRead);
    });
  } finally {
    await page.close().catch(() => {});
  }
}

function sendBoardAssetBytes(req: Request, res: Response, servable: { path: string; contentType: string }, sizeBytes: number): void {
  res.setHeader('Content-Security-Policy', BOARD_MEDIA_SANDBOX_POLICY);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
  res.setHeader('Accept-Ranges', 'bytes');
  const byteRange = decideByteRange(req.headers.range, sizeBytes);
  if (byteRange.kind === 'unsatisfiable') {
    res.status(416).setHeader('Content-Range', `bytes */${sizeBytes}`);
    res.end();
    return;
  }
  res.setHeader('Content-Type', servable.contentType);
  if (byteRange.kind === 'partial') {
    res.status(206);
    res.setHeader('Content-Range', `bytes ${byteRange.start}-${byteRange.end}/${sizeBytes}`);
    res.setHeader('Content-Length', String(byteRange.end - byteRange.start + 1));
    pipeline(fs.createReadStream(servable.path, { start: byteRange.start, end: byteRange.end }), res, () => {});
    return;
  }
  res.setHeader('Content-Length', String(sizeBytes));
  pipeline(fs.createReadStream(servable.path), res, () => {});
}

const BOARD_PAGE_FIT_SCALE_MAX = 3;
const BOARD_PAGE_FIT_MARGIN = 0.92;
const BOARD_PAGE_CONTENT_FITTER = Buffer.from(`<script>(function(root){
var fitScaleMax=${BOARD_PAGE_FIT_SCALE_MAX},fitMargin=${BOARD_PAGE_FIT_MARGIN},replacedTags=/^(IMG|SVG|CANVAS|VIDEO|IFRAME|INPUT|BUTTON|SELECT|TEXTAREA|PROGRESS|METER|HR)$/;
function isClear(color){return color==="transparent"||/rgba\\([^)]*,\\s*0\\)$/.test(color)}
function paints(element,style){if(replacedTags.test(element.tagName.toUpperCase()))return true;if(!isClear(style.backgroundColor)||style.backgroundImage!=="none"||style.boxShadow!=="none")return true;return ["Top","Right","Bottom","Left"].some(function(side){return parseFloat(style["border"+side+"Width"])>0&&!isClear(style["border"+side+"Color"])})}
function grow(box,rect){if(rect.width<=0||rect.height<=0)return box;if(!box)return{left:rect.left,top:rect.top,right:rect.right,bottom:rect.bottom};return{left:Math.min(box.left,rect.left),top:Math.min(box.top,rect.top),right:Math.max(box.right,rect.right),bottom:Math.max(box.bottom,rect.bottom)}}
function paintedBox(scope){var box=null,walker=document.createTreeWalker(scope,NodeFilter.SHOW_ELEMENT|NodeFilter.SHOW_TEXT),range=document.createRange(),node=walker.nextNode();while(node){if(node.nodeType===3){if(node.data.trim()){range.selectNodeContents(node);box=grow(box,range.getBoundingClientRect())}node=walker.nextNode();continue}var style=getComputedStyle(node);if(style.display==="none"||style.visibility==="hidden"){node=walker.nextSibling()||nextOutside(walker);continue}if(paints(node,style))box=grow(box,node.getBoundingClientRect());if(node.shadowRoot)box=joinBoxes(box,paintedBox(node.shadowRoot));if(node.tagName.toUpperCase()==="SVG"){node=walker.nextSibling()||nextOutside(walker);continue}node=walker.nextNode()}return box}
function joinBoxes(box,other){return other?grow(box,{left:other.left,top:other.top,right:other.right,bottom:other.bottom,width:other.right-other.left,height:other.bottom-other.top}):box}
function nextOutside(walker){while(walker.parentNode()){var sibling=walker.nextSibling();if(sibling)return sibling}return null}
function clearFit(body){["transform","transform-origin","width","box-sizing"].forEach(function(property){body.style.removeProperty(property)})}
function boxAt(body,scale){body.style.setProperty("box-sizing","border-box");body.style.setProperty("width",innerWidth*fitMargin/scale+"px");var box=paintedBox(body);if(!box)return null;var width=box.right-box.left,height=box.bottom-box.top;return width*scale<=innerWidth*fitMargin&&height*scale<=innerHeight*fitMargin?{box:box,width:width,height:height}:null}
function fit(){var body=document.body;if(!body)return;clearFit(body);if(root.scrollHeight>innerHeight||root.scrollWidth>innerWidth||!isClear(getComputedStyle(body).backgroundColor))return;var low=1,high=fitScaleMax,best=null;for(var step=0;step<7;step++){var scale=(low+high)/2,fitted=boxAt(body,scale);if(fitted){best={scale:scale,fitted:fitted};low=scale}else high=scale}var top=boxAt(body,fitScaleMax);if(top)best={scale:fitScaleMax,fitted:top};if(!best||best.scale<1.05){clearFit(body);return}var fitted=boxAt(body,best.scale),box=fitted.box,scale=best.scale;body.style.setProperty("transform-origin","0 0");body.style.setProperty("transform","translate("+((innerWidth-fitted.width*scale)/2-box.left*scale)+"px,"+((innerHeight-fitted.height*scale)/2-box.top*scale)+"px) scale("+scale+")")}
addEventListener("load",function(){fit();if(document.fonts)document.fonts.ready.then(fit)});
addEventListener("resize",fit);
})(document.documentElement)</script>`.replaceAll('\n', ''));
const BOARD_PAGE_INJECTIONS = [BOARD_PAGE_BASE_STYLE, BOARD_PAGE_PARAMS_BRIDGE, BOARD_PAGE_INPUT_REPORTER, BOARD_PAGE_CONTENT_FITTER];
const PANE_PAGE_STYLE = Buffer.from('<style>@layer{:where(body){padding:4px}html{box-sizing:border-box!important;padding-inline:var(--glimmervoid-viewport-page-inset,var(--glimmervoid-page-inset,18px))!important}}</style>');
const PANE_PAGE_HEIGHT_REPORTER = Buffer.from(`<script>(function(dashboard,root){
var isParsed=false,sentHeight=-1,seenHeight=0,seenViewportHeight=innerHeight,startViewportHeight=innerHeight,pageChanges=0,seenPageChanges=0,queuedFrame=0,autoHeight=new CSSStyleSheet(),noInset=new CSSStyleSheet(),startHeightByElement=new WeakMap();
autoHeight.replaceSync("html,body{height:auto!important}");autoHeight.disabled=true;noInset.replaceSync("html{--glimmervoid-viewport-page-inset:0px}");noInset.disabled=true;document.adoptedStyleSheets.push(autoHeight,noInset);
function rootHeight(){return Math.ceil(root.getBoundingClientRect().height)}
function naturalHeight(){autoHeight.disabled=false;var height=rootHeight();autoHeight.disabled=true;return height}
function contentHeight(){var height=rootHeight();if(height!==innerHeight||(root.scrollHeight<=innerHeight&&seenHeight<=startViewportHeight))return height;var natural=naturalHeight();if(natural===height)return height;return Math.max(natural,startViewportHeight)}
function send(height){if(height===sentHeight)return;sentHeight=height;dashboard.postMessage({type:${JSON.stringify(BOARD_PAGE_CONTENT_HEIGHT_MESSAGE)},contentHeight:height},"*")}
function isShrinkHeld(height){return !isParsed&&height<innerHeight}
function isHidden(){return innerHeight===0||root.getClientRects().length===0}
function overflowsSideways(){return root.scrollWidth>root.clientWidth}
function fitInset(){noInset.disabled=true;if(!overflowsSideways())return;noInset.disabled=false;if(overflowsSideways())noInset.disabled=true}
function report(){if(isHidden())return;fitInset();if(startViewportHeight===0)startViewportHeight=seenViewportHeight=innerHeight;var height=contentHeight();if(isShrinkHeld(height))return;var heightGrowth=height-seenHeight,viewportGrowth=innerHeight-seenViewportHeight,isUnchanged=heightGrowth===0&&viewportGrowth===0,followsViewport=pageChanges===seenPageChanges&&(heightGrowth===viewportGrowth||(viewportGrowth>0&&heightGrowth>viewportGrowth));seenHeight=height;seenViewportHeight=innerHeight;seenPageChanges=pageChanges;if(!isUnchanged&&!(viewportGrowth!==0&&followsViewport))send(height)}
function queueReport(){if(queuedFrame!==0)return;queuedFrame=requestAnimationFrame(function(){queuedFrame=0;report()})}
function remember(event){startHeightByElement.set(event.target,contentHeight())}
function settle(event){var height=contentHeight();if(isShrinkHeld(height)||startHeightByElement.get(event.target)===height)return;seenHeight=height;seenViewportHeight=innerHeight;seenPageChanges=pageChanges;send(seenHeight)}
new MutationObserver(function(){pageChanges+=1;queueReport()}).observe(root,{subtree:true,childList:true,attributes:true,characterData:true});
addEventListener("DOMContentLoaded",function(){isParsed=true;queueReport()});
addEventListener("load",function(){report();new ResizeObserver(report).observe(root);if(document.fonts)document.fonts.ready.then(report);document.addEventListener("load",queueReport,true)});
addEventListener("transitionrun",remember);
addEventListener("animationstart",remember);
addEventListener("transitionend",settle);
addEventListener("animationend",settle);
})(parent,document.documentElement)</script>`.replaceAll('\n', ''));
const PANE_PAGE_INJECTIONS = [BOARD_PAGE_BASE_STYLE, PANE_PAGE_STYLE, BOARD_PAGE_PARAMS_BRIDGE, PANE_PAGE_HEIGHT_REPORTER, DISPLAY_ELEMENT_PICKER_SCRIPT];

function pageInjectionsFor(req: Request): readonly Buffer[] {
  return req.query[BOARD_PAGE_PANE_QUERY] === undefined ? BOARD_PAGE_INJECTIONS : PANE_PAGE_INJECTIONS;
}

function setBoardPageHeaders(res: Response, contentType: string, pageSizeBytes: number, injections: readonly Buffer[]): void {
  res.setHeader('Content-Security-Policy', BOARD_PAGE_SANDBOX_POLICY);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', contentType);
  res.setHeader('Content-Length', String(injections.reduce((total, injection) => total + injection.byteLength, pageSizeBytes)));
}

function sendBoardPage(res: Response, servable: { path: string; contentType: string }, sizeBytes: number, preludeOffset: number, injections: readonly Buffer[]): void {
  setBoardPageHeaders(res, servable.contentType, sizeBytes, injections);
  pipeline(async function* pageWithInjectionsAfterPrelude() {
    if (preludeOffset > 0) yield* fs.createReadStream(servable.path, { end: preludeOffset - 1 });
    yield* injections;
    yield* fs.createReadStream(servable.path, { start: preludeOffset });
  }, res, () => {});
}

async function smallestMembersWithinInlineBudget(assets: WhiteboardAssetStore, assetId: string): Promise<Map<string, Buffer>> {
  const sizedMembers: { memberPath: string; path: string; sizeBytes: number }[] = [];
  for (const memberPath of assets.memberPathsOf(assetId)) {
    const member = assets.servableMemberOf(assetId, memberPath);
    if (member) sizedMembers.push({ memberPath, path: member.path, sizeBytes: (await fsp.stat(member.path)).size });
  }
  const bytesByMemberPath = new Map<string, Buffer>();
  let readBytes = 0;
  for (const member of sizedMembers.sort((left, right) => left.sizeBytes - right.sizeBytes)) {
    readBytes += member.sizeBytes;
    if (readBytes > BOARD_PAGE_INLINE_BUDGET_BYTES) break;
    bytesByMemberPath.set(member.memberPath, await fsp.readFile(member.path));
  }
  return bytesByMemberPath;
}

function serveInlinedBoardPage(res: Response, assets: WhiteboardAssetStore, assetId: string, page: { path: string; contentType: string }, injections: readonly Buffer[]): void {
  Promise.all([fsp.readFile(page.path, 'utf8'), smallestMembersWithinInlineBudget(assets, assetId)]).then(async ([pageText, bytesByMemberPath]) => {
    const inlined = pageWithInlinedMembers(pageText, bytesByMemberPath);
    const pageBytes = Buffer.from(inlined.page, 'utf8');
    const importMapBytes = Buffer.from(inlined.importMap ?? '', 'utf8');
    const preludeOffset = await offsetAfterPagePrelude(async (position, byteCount) => pageBytes.subarray(position, position + byteCount));
    setBoardPageHeaders(res, page.contentType, pageBytes.byteLength + importMapBytes.byteLength, injections);
    res.end(Buffer.concat([pageBytes.subarray(0, preludeOffset), importMapBytes, ...injections, pageBytes.subarray(preludeOffset)]));
  }).catch(() => {
    if (!res.headersSent) res.status(404).end();
  });
}

const OPAQUE_ORIGIN = 'null';

function serveBoardPageMember(req: Request, res: Response, member: { path: string; contentType: string }): void {
  res.setHeader('Vary', 'Origin');
  if (req.headers.origin === OPAQUE_ORIGIN) res.setHeader('Access-Control-Allow-Origin', OPAQUE_ORIGIN);
  if (isPage(member)) {
    serveBoardAsset(req, res, member);
    return;
  }
  fsp.stat(member.path).then((stats) => sendBoardAssetBytes(req, res, member, stats.size), () => {
    if (!res.headersSent) res.status(404).end();
  });
}

function inlineDispositionOf(savedName: string): string {
  const asciiName = savedName.replace(/[^\x20-\x7e]/g, '_');
  const encodedName = encodeURIComponent(savedName).replace(/['()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
  return `inline; filename="${asciiName}"; filename*=UTF-8''${encodedName}`;
}

function nameInlineIfSavable(res: Response, rawName: unknown): void {
  const savedName = typeof rawName === 'string' ? savableFileName(rawName) : null;
  if (savedName !== null) res.setHeader('Content-Disposition', inlineDispositionOf(savedName));
}

function serveBoardPageFile(req: Request, res: Response, assets: WhiteboardAssetStore | null, assetId: string, memberPath: string): void {
  if (memberPath === BOARD_PAGE_ENTRY_PATH) {
    const page = assets?.servableOf(`${assetId}.html`) ?? null;
    if (!page) {
      res.status(404).end();
      return;
    }
    nameInlineIfSavable(res, req.query[BOARD_PAGE_SAVED_NAME_QUERY]);
    if (assets && assets.memberPathsOf(assetId).length > 0) {
      serveInlinedBoardPage(res, assets, assetId, page, pageInjectionsFor(req));
      return;
    }
    serveBoardAsset(req, res, page);
    return;
  }
  const member = assets?.servableMemberOf(assetId, memberPath) ?? null;
  if (!member) {
    res.status(404).end();
    return;
  }
  serveBoardPageMember(req, res, member);
}

function isPage(servable: { contentType: string }): boolean {
  return servable.contentType.startsWith('text/html');
}

function serveBoardAsset(req: Request, res: Response, servable: { path: string; contentType: string }): void {
  const answerMissing = () => {
    if (!res.headersSent) res.status(404).end();
  };
  if (!isPage(servable)) {
    fsp.stat(servable.path).then((stats) => sendBoardAssetBytes(req, res, servable, stats.size), answerMissing);
    return;
  }
  Promise.all([fsp.stat(servable.path), pagePreludeOffsetOf(servable.path)]).then(([stats, preludeOffset]) => sendBoardPage(res, servable, stats.size, preludeOffset, pageInjectionsFor(req)), answerMissing);
}

async function reserveIncomingUnlessAborted(req: Request, assets: WhiteboardAssetStore): Promise<string | null> {
  let isAbortedBeforeReceive = false;
  const markAbortedBeforeReceive = () => { isAbortedBeforeReceive = true; };
  req.on('error', markAbortedBeforeReceive);
  const incomingPath = await assets.reserveIncomingPath();
  req.off('error', markAbortedBeforeReceive);
  return isAbortedBeforeReceive || req.destroyed ? null : incomingPath;
}

async function receiveBoardMedia({ req, res, assets, name }: { req: Request; res: Response; assets: WhiteboardAssetStore; name: string }): ReturnType<WhiteboardAssetStore['adoptIncoming']> {
  const declaredBytes = declaredContentLength(req);
  const overCap = { ok: false as const, status: 413, error: `${name} is larger than the ${ASSET_INPUT_CAP_BYTES / (1024 * 1024)} MB a board takes` };
  if (declaredBytes !== null && declaredBytes > ASSET_INPUT_CAP_BYTES) {
    req.resume();
    return overCap;
  }
  const incomingPath = await reserveIncomingUnlessAborted(req, assets);
  if (incomingPath === null) return { ok: false, ...UPLOAD_FAILURE_REPLIES.aborted };
  try {
    const received = await streamRequestToFile({ req, res, savedPath: incomingPath, capBytes: ASSET_INPUT_CAP_BYTES });
    if (!received.ok) return received.reason === 'over-cap' ? overCap : { ok: false, ...UPLOAD_FAILURE_REPLIES[received.reason] };
    const adopted = await assets.adoptIncoming(incomingPath, name, null);
    if (!adopted.ok) return adopted;
    return { ...adopted, media: { ...adopted.media, source: { from: 'upload', name } } };
  } finally {
    await fsp.rm(incomingPath, { force: true }).catch(() => {});
  }
}

function mountHostAllowList(app: Express, allowedHosts: string[]): void {
  app.use((req, res, next) => {
    if (decideHostAllowed(req.headers.host, allowedHosts)) {
      next();
      return;
    }
    sendRefusal(res, 'host-not-allowed', 'text/plain', 'Host not allowed');
  });
}

const DEFAULT_HEAVY_PRETOOL_HOLD_MS = 25_000;
const SHELL_TOOL_NAME_PATTERN = /^(?:bash|shell|terminal|run_command|execute_command|run_terminal_cmd|exec_command)$/i;

function toolNameFromHookPayload(payload: Record<string, unknown>): string {
  if (typeof payload.tool_name === 'string') return payload.tool_name;
  if (typeof payload.toolName === 'string') return payload.toolName;
  const toolCall = payload.toolCall && typeof payload.toolCall === 'object' ? payload.toolCall as Record<string, unknown> : null;
  return typeof toolCall?.name === 'string' ? toolCall.name : '';
}

function isShellToolPayload(payload: Record<string, unknown>): boolean {
  const toolName = toolNameFromHookPayload(payload);
  return !toolName || SHELL_TOOL_NAME_PATTERN.test(toolName);
}

function shellCommandFromHookPayload(payload: Record<string, unknown>): string | null {
  if (!isShellToolPayload(payload)) return null;
  const rawInput = payload.tool_input ?? payload.toolInput;
  const toolInput = rawInput && typeof rawInput === 'object' ? rawInput as Record<string, unknown> : null;
  const toolCall = payload.toolCall && typeof payload.toolCall === 'object' ? payload.toolCall as Record<string, unknown> : null;
  const toolCallArgs = toolCall?.args && typeof toolCall.args === 'object' ? toolCall.args as Record<string, unknown> : null;
  const candidates = [toolInput?.command, toolInput?.CommandLine, toolInput?.cmd, toolCallArgs?.CommandLine, toolCallArgs?.command, payload.command];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate;
  }
  return null;
}

function toolUseIdFromHookPayload(payload: Record<string, unknown>): string | null {
  const toolCall = payload.toolCall && typeof payload.toolCall === 'object' ? payload.toolCall as Record<string, unknown> : null;
  const candidates = [payload.tool_use_id, payload.toolUseId, payload.tool_call_id, payload.call_id, toolCall?.id];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate;
  }
  return null;
}

function mountAgentIngressRoutes(app: Express, dependencies: AgentIngressDependencies): void {
  const {
    hookRouter,
    getSession,
    getUsage,
    refocusContextFor = () => ({ taskTitle: null }),
    takePromptSupervision = () => null,
    getAgentApi = () => null,
    getWhiteboardAssets = () => null,
    getWhiteboardLayouts = () => null,
    recordOutcome = () => {},
    isPlanGateOn = () => false,
    heavyCommandGate,
    heavyPreToolHoldMs = DEFAULT_HEAVY_PRETOOL_HOLD_MS,
    logger = console,
  } = dependencies;

  function toolHookHintReply(glimmervoidId: string, event: string, payload: Record<string, unknown>): ToolHookContextResponse | null {
    const session = getSession(glimmervoidId);
    const agentApi = getAgentApi();
    if (!session || !agentApi) return null;
    const hint = session.takeCommandHint(event, payload, (command) => agentApi.refuseRole(session, command) === null);
    return hint === null ? null : toolHookContextReplyOf(hint);
  }

  function inTurnNoticeHookReply(glimmervoidId: string, event: string, payload: Record<string, unknown>): Record<string, unknown> | null {
    const session = getSession(glimmervoidId);
    const agentApi = getAgentApi();
    if (!session || !agentApi) return null;
    const adapter = getAdapter(session.agentId);
    return inTurnNoticeReplyFor({
      event,
      payload,
      hasToolHookContext: adapter?.capabilities.toolHookContext === true,
      promptContextReply: adapter?.promptContextReply ?? null,
      takeNotice: () => agentApi.takeInTurnNotice(session.id, { path: 'hook', via: event }),
    });
  }

  app.post('/hook/:glimmervoidId/:event', (req, res) => {
    if (!isLoopbackRequest(req)) {
      recordOutcome('hookRejectedNonLoopback');
      res.status(403).end();
      return;
    }
    const hookEventName = knownHookEventName(req.params.event);
    const bodyCapBytes = isHeldHookRoute(hookEventName) ? LONG_TEXT_HOOK_BODY_CAP_BYTES : hookBodyCapBytes(hookEventName);
    const overCap = (declaredBytes: string) => {
      if (SILENT_OVERSIZE_HOOK_EVENTS.has(hookEventName)) return;
      logger.warn(`[hook] ${hookEventName} body of ${declaredBytes} bytes is over the ${bodyCapBytes} byte cap and was refused`);
    };
    const abandonedByClaudeCode = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) abandonedByClaudeCode.abort();
    });
    const readBody = SILENT_OVERSIZE_HOOK_EVENTS.has(hookEventName)
      ? readCappedBodyOrDrainHead(req, bodyCapBytes, AGENT_OVERSIZE_DRAIN_BYTES)
      : readCappedBody(req, bodyCapBytes, overCap).then((body) => (body === null ? null : { kind: 'ok' as const, body }));
    void readBody.then(async (bodyResult) => {
      if (bodyResult === null) return;
      const token = presentedToken(req);
      const isOversizeBody = bodyResult.kind === 'oversize';
      const parsedPayload: Record<string, unknown> = isOversizeBody
        ? (bodyResult.hasTopLevelAgentId ? { agent_id: 'oversize-subagent' } : {})
        : parseJsonBody(bodyResult.body);
      const payload = !isOversizeBody && hookRouter.enrich
        ? await hookRouter.enrich({ glimmervoidId: req.params.glimmervoidId, event: req.params.event, token, payload: parsedPayload })
        : parsedPayload;
      const output = hookRouter.handle({
        glimmervoidId: req.params.glimmervoidId,
        event: req.params.event,
        token,
        payload,
      });
      if (output.reason === 'foreign-conversation') {
        if (!res.headersSent && !res.writableEnded && !res.destroyed) res.status(200).end();
        return;
      }
      if (output.status === 200 && isStatuslineEvent(req.params.event)) {
        getUsage().ingestStatusline(payload, req.params.glimmervoidId);
      }
      const canReply = output.status === 200 && req.headers[UNHEARD_HOOK_HEADER] === undefined;
      const refocusReply = refocusReplyFor({
        accepted: canReply,
        event: req.params.event,
        payload,
        readContext: () => refocusContextFor(req.params.glimmervoidId),
        takePromptSupervision: (turn) => takePromptSupervision(req.params.glimmervoidId, turn),
        takeResumeNote: () => getSession(req.params.glimmervoidId)?.takeResumeNote() ?? null,
      });
      const isResponseClosed = !canReply || res.destroyed || res.closed || res.writableEnded || abandonedByClaudeCode.signal.aborted;
      const toolHint = canReply ? toolHookHintReply(req.params.glimmervoidId, req.params.event, payload) : null;
      const inTurnNotice = !isResponseClosed && req.query?.async !== '1' ? inTurnNoticeHookReply(req.params.glimmervoidId, req.params.event, payload) : null;
      const agentReply = mergeHookAgentReplies([refocusReply, toolHint, inTurnNotice]);
      const answer = (decision: Record<string, unknown> | null) => {
        if (res.headersSent || res.writableEnded || res.destroyed) return;
        if (output.status !== 200) {
          res.status(output.status).json({ ok: false, reason: output.reason });
          return;
        }
        const replyForAgent = decision ? { ...agentReply, ...decision } : agentReply;
        if (Object.keys(replyForAgent).length === 0) {
          res.status(200).end();
          return;
        }
        res.status(200).json(replyForAgent);
      };
      const eventLower = req.params.event.toLowerCase();
      if (output.status === 200 && heavyCommandGate && (eventLower === 'posttooluse' || eventLower === 'posttoolusefailure')) {
        const toolUseId = toolUseIdFromHookPayload(payload);
        if (toolUseId !== null || isShellToolPayload(payload)) {
          heavyCommandGate.releaseByToolUse(req.params.glimmervoidId, toolUseId);
        }
      }
      const openHold = canReply ? holdOpenerFor(eventLower) : null;
      const holdingSession = openHold ? getSession(req.params.glimmervoidId) : null;
      const heavyCommandClass = !isResponseClosed && heavyCommandGate && eventLower === 'pretooluse'
        ? classifyHeavyCommand(shellCommandFromHookPayload(payload) ?? '')
        : null;
      const heldDecision = (openHold && holdingSession ? openHold(holdingSession, payload, abandonedByClaudeCode.signal, isPlanGateOn()) : null)
        || (heavyCommandClass && heavyCommandGate
          ? heavyCommandGate.acquire({
            sessionId: req.params.glimmervoidId,
            toolUseId: toolUseIdFromHookPayload(payload),
            commandClass: heavyCommandClass,
            maxWaitMs: heavyPreToolHoldMs,
            signal: abandonedByClaudeCode.signal,
          }).then((outcome) => {
            if (outcome.status === 'granted' && (res.destroyed || res.closed || res.writableEnded || abandonedByClaudeCode.signal.aborted)) {
              heavyCommandGate.release(outcome.lease.id);
            }
            return null;
          })
          : null);
      if (!heldDecision) {
        answer(null);
        return;
      }
      heldDecision.then(answer, () => { answer(null); });
    });
  });

  mountAgentMcp(app, {
    getSession, getAgentApi, getWhiteboardAssets, getWhiteboardLayouts, isLoopback: isLoopbackRequest, logger,
    isOriginAllowed: (req) => decideOriginAllowed(req.headers.origin, [], { listenerPorts: req.socket.localPort ?? [] }),
  });

  app.post('/agent/:glimmervoidId/:verb', (req, res) => {
    const agentApi = getAgentApi();
    const session = getSession(req.params.glimmervoidId);
    const verb = req.params.verb;
    const verdict = decideAgentRequest({
      sessionId: req.params.glimmervoidId,
      presentedToken: presentedToken(req),
      expectedToken: session?.agentToken ?? null,
      isLoopback: isLoopbackRequest(req),
    });
    const bodyCapBytes = AGENT_BODY_CAP_BYTES_BY_VERB.get(verb) ?? HOOK_BODY_CAP_BYTES;
    const overCap = (declaredBytes: string) => {
      logger.warn(`[agent] a ${declaredBytes} byte body is over the ${bodyCapBytes} byte cap and was refused`);
      if (res.headersSent || req.destroyed) return;
      if (!verdict.ok || !session) {
        refuseAgentRequest(res);
        return;
      }
      res.status(413).json({ ok: false, error: `a ${verb} request carries at most ${bodyCapBytes} bytes, so nothing changed` });
    };
    void readCappedBody(req, bodyCapBytes, overCap, { drainBytes: AGENT_OVERSIZE_DRAIN_BYTES }).then((body) => {
      if (body === null) return;
      if (!verdict.ok || !session) {
        refuseAgentRequest(res);
        return;
      }
      if (!agentApi) { refuseAgentRequest(res); return; }
      answerAgentVerb({ res, agentApi, session, verb, payload: parseJsonBody(body) });
    });
  });
}

function mountCommitSigningRoute(app: Express, { getSession, sshSigner, logger }: {
  getSession: (id: string) => Session | null;
  sshSigner: Pick<SshSigner, 'sign'> | null;
  logger: Pick<Console, 'warn'>;
}): void {
  app.post('/sign/:glimmervoidId', (req, res) => {
    const session = getSession(req.params.glimmervoidId);
    const verdict = decideAgentRequest({
      sessionId: req.params.glimmervoidId,
      presentedToken: presentedToken(req),
      expectedToken: session?.commitSigningToken ?? null,
      isLoopback: isLoopbackRequest(req),
    });
    const overCap = (declaredBytes: string) => {
      logger.warn(`[sign] a ${declaredBytes} byte body is over the ${SSH_SIGN_BODY_CAP_BYTES} byte cap and was refused`);
    };
    void readCappedBody(req, SSH_SIGN_BODY_CAP_BYTES, overCap).then(async (body) => {
      if (body === null) return;
      if (!verdict.ok || !session || !sshSigner) {
        refuseAgentRequest(res);
        return;
      }
      const request = SshSignRequest.safeParse(parseJsonBody(body));
      const publicKey = request.success ? parseSshPublicKey(request.data.publicKey) : null;
      if (!request.success || !publicKey) {
        res.status(400).json({ ok: false, error: request.success ? 'publicKey is not an ssh public key' : request.error.issues[0]?.message ?? 'invalid request' });
        return;
      }
      const payload = Buffer.from(request.data.payload, 'base64');
      if (!isSignableGitObject(payload)) {
        res.status(400).json({ ok: false, error: 'only a git commit or tag object can be signed' });
        return;
      }
      const outcome = await sshSigner.sign({ publicKey, namespace: request.data.namespace, payload })
        .catch((error: unknown) => ({ ok: false as const, error: `could not sign: ${errorMessage(error)}` }));
      res.status(outcome.ok ? 200 : 503).json(outcome);
    });
  });
}

const GITHUB_GIT_HOST = 'github.com';
const NO_GIT_CREDENTIAL: GitCredentialReply = { found: false };
const SANDBOXED_GIT_PASSWORD = 'placed-by-the-glimmervoid-egress-proxy';

function gitCredentialReplyOf(grant: GithubUserGrant | null, isSandboxed: boolean): GitCredentialReply {
  if (grant === null) return NO_GIT_CREDENTIAL;
  return { found: true, username: grant.login, password: isSandboxed ? SANDBOXED_GIT_PASSWORD : grant.token, passwordExpiryUtc: Math.floor(grant.expiresAtMs / 1000) };
}

function mountGitCredentialRoute(app: Express, { getSession, githubUserCredential, logger }: {
  getSession: (id: string) => Session | null;
  githubUserCredential: () => Promise<GithubUserGrant | null>;
  logger: Pick<Console, 'warn'>;
}): void {
  app.post(`${GIT_CREDENTIAL_PATH_PREFIX}:glimmervoidId`, (req, res) => {
    const session = getSession(req.params.glimmervoidId);
    const verdict = decideAgentRequest({
      sessionId: req.params.glimmervoidId,
      presentedToken: presentedToken(req),
      expectedToken: session?.gitCredentialToken ?? null,
      isLoopback: isLoopbackRequest(req),
    });
    const overCap = (declaredBytes: string) => {
      logger.warn(`[git-credential] a ${declaredBytes} byte body is over the ${GIT_CREDENTIAL_BODY_CAP_BYTES} byte cap and was refused`);
    };
    void readCappedBody(req, GIT_CREDENTIAL_BODY_CAP_BYTES, overCap).then(async (body) => {
      if (body === null) return;
      if (!verdict.ok || !session) {
        refuseAgentRequest(res);
        return;
      }
      const request = GitCredentialRequest.safeParse(parseJsonBody(body));
      if (!request.success || request.data.protocol !== 'https' || request.data.host.toLowerCase() !== GITHUB_GIT_HOST) {
        res.json(NO_GIT_CREDENTIAL);
        return;
      }
      const grant = await githubUserCredential().catch((error: unknown) => {
        logger.warn(`[git-credential] could not read the GitHub user token: ${errorMessage(error)}`);
        return null;
      });
      res.json(gitCredentialReplyOf(grant, session.isSandboxed));
    });
  });
}

const PR_ACTION_REPORT_ERRORS: Record<401 | 404 | 409, string> = {
  401: 'the token does not match this run',
  404: 'no PR action run has that id',
  409: 'this run already has a final outcome',
};

function mountPrActionReportRoute(app: Express, { getPrActionReports, remoteListenerPort, logger }: {
  getPrActionReports: () => Pick<PrFlowsWiring, 'acceptPrActionReport'> | null;
  remoteListenerPort: () => number | null;
  logger: Pick<Console, 'warn'>;
}): void {
  app.post(PR_ACTION_REPORT_ROUTE, (req, res) => {
    if (classifyRequestOrigin({ localPort: req.socket.localPort, remoteListenerPort: remoteListenerPort() }) === 'remote') {
      refuseAgentRequest(res);
      return;
    }
    const overCap = (declaredBytes: string) => {
      logger.warn(`[pr-action] a ${declaredBytes} byte report is over the ${PR_ACTION_REPORT_BODY_CAP_BYTES} byte cap and was refused`);
    };
    void readCappedBody(req, PR_ACTION_REPORT_BODY_CAP_BYTES, overCap).then(async (bodyText) => {
      if (bodyText === null) return;
      const reports = getPrActionReports();
      const token = presentedToken(req);
      if (!isLoopbackRequest(req) || !reports) {
        refuseAgentRequest(res);
        return;
      }
      if (token === null) {
        res.status(401).json({ ok: false, error: PR_ACTION_REPORT_ERRORS[401] });
        return;
      }
      const report = PrActionReportBody.safeParse(parseJsonBody(bodyText));
      if (!report.success) {
        res.status(400).json({ ok: false, error: report.error.issues[0]?.message ?? 'invalid report' });
        return;
      }
      const status = await reports.acceptPrActionReport(req.params.runId ?? '', token, report.data);
      if (status === 200) {
        res.status(200).json({ ok: true });
        return;
      }
      res.status(status).json({ ok: false, error: PR_ACTION_REPORT_ERRORS[status] });
    });
  });
}

function createAgentIngressApp(dependencies: AgentIngressDependencies): Express {
  const app = express();
  mountHostAllowList(app, dependencies.allowedHosts);
  mountAgentIngressRoutes(app, dependencies);
  mountCommitSigningRoute(app, { getSession: dependencies.getSession, sshSigner: dependencies.sshSigner ?? null, logger: dependencies.logger ?? console });
  mountGitCredentialRoute(app, { getSession: dependencies.getSession, githubUserCredential: dependencies.githubUserCredential ?? (async () => null), logger: dependencies.logger ?? console });
  return app;
}

async function listenAgentIngressSocket({ socketPath, ingressApp }: { socketPath: string; ingressApp: RequestListener }): Promise<{ close(): Promise<void> }> {
  await fsp.rm(socketPath, { force: true });
  const server = http.createServer(ingressApp);
  server.on('connection', (socket: Socket) => { agentIngressSocketConnections.add(socket); });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.off('error', reject);
      resolve();
    });
  });
  return {
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}

const mountPreAuthMachineRoutes = (app: Express, machines: BackendHttpDependencies['machines']): void => { machines?.mountPreAuthRoutes?.(app); };
function createBackendHttpApp(dependencies: BackendHttpDependencies): Express {
  const {
    staticDir,
    customSoundsDir = resolveCustomSoundsDir(glimmervoidHomeDir()),
    remote,
    remoteAuth,
    allowedHosts,
    listenerPortsFor,
    remoteListenerPort = () => null,
    tokenMatches = () => false,
    openUrlOnHost = async () => 'unsupported-platform',
    startCliSession = null,
    isLinkPreviewEnabled = () => false,
    fetchLinkPreview = async () => ({}),
    speech = NO_SPEECH_SERVICE,
    frameSecret = crypto.randomBytes(32),
    logger = console,
  } = dependencies;
  const app = express();

  mountHostAllowList(app, allowedHosts);
  app.use((_req, res, next) => {
    res.setHeader('Content-Security-Policy', DASHBOARD_FRAME_POLICY);
    next();
  });

  const frameViewerAuth = { remoteListenerPort, devices: remoteAuth };
  mountPreviewProxy(app, { secret: frameSecret, isPreviewShown: dependencies.isPreviewShown ?? (() => false), glimmervoidPortsFor: (request) => listenerPortsFor(request.socket), viewerAuth: frameViewerAuth, machineFrames: dependencies.machines?.frames, logger });
  mountKeyedFrameRoutes(app, {
    secret: frameSecret, viewerAuth: frameViewerAuth, packFileSource: dependencies.getPackFile ?? null, packPreviews: dependencies.packPreviews ?? null,
    serveBoardPageFile: (req, res, assetId, memberPath) => serveBoardPageFile(req, res, dependencies.getWhiteboardAssets?.() ?? null, assetId, memberPath),
  });
  mountPackPreviewRoutes(app, dependencies.packPreviews ?? null, frameViewerAuth); mountPreAuthMachineRoutes(app, dependencies.machines);
  if (remoteAuth) { app.use(remoteAuth.httpMiddleware); remoteAuth.mountPairRoutes(app); }
  const callerGuard: LocalCallerGuard = { remoteListenerPort, listenerPortsFor, tokenMatches };
  dependencies.machines?.mountRoutes(app, (request) => localCliRefusal(request, callerGuard));
  mountFrameOpenRoute(app, frameSecret, frameViewerAuth);

  app.get(CONTROL_TOKEN_ROUTE, (req, res) => {
    const origin = req.headers.origin;
    if (origin && !decideOriginAllowed(origin, remote.allowedOrigins, { listenerPorts: listenerPortsFor(req.socket) })) {
      res.status(403).json({ error: 'origin not allowed' });
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json({ token: dependencies.pageToken });
  });

  app.post('/open-external', (req, res) => {
    answerOpenExternal({ req, res, remoteListenerPort, listenerPortsFor, tokenMatches, openUrlOnHost, logger });
  });

  app.post('/start-session', (request, response) => {
    answerStartSession({ request, response, callerGuard, startCliSession, logger });
  });

  app.post(LINK_PREVIEW_ROUTE, (req, res) => {
    answerLinkPreview({ req, res, remoteListenerPort, listenerPortsFor, tokenMatches, isLinkPreviewEnabled, fetchLinkPreview });
  });

  mountPrActionReportRoute(app, { getPrActionReports: dependencies.getPrActionReports ?? (() => null), remoteListenerPort, logger });

  const speechGuard: SpeechRouteGuard = { allowedOrigins: remote.allowedOrigins, ...callerGuard };
  app.post(SPEECH_TRANSCRIBE_ROUTE, (request, response) => {
    if (isSpeechRequestRefused(request, response, speechGuard)) return;
    answerSpeechTranscribe(request, response, speech);
  });
  app.post(SPEECH_STATUS_ROUTE, (request, response) => {
    if (isSpeechRequestRefused(request, response, speechGuard)) return;
    answerSpeechStatus(request, response, speech.readStatus);
  });
  app.post(SPEECH_INSTALL_ROUTE, (request, response) => {
    if (isSpeechRequestRefused(request, response, speechGuard)) return;
    answerSpeechStatus(request, response, speech.startInstall);
  });

  app.post('/upload/:sessionId', (req, res) => {
    const declaredBytes = declaredContentLength(req);
    const refuse = (sessionLabel: string, status: number, error: string) => {
      logger.warn(`[upload] session ${sessionLabel} refused: ${error}, declared ${declaredBytes ?? 'unknown'} bytes`);
      res.status(status).json({ error });
    };
    const sess = dependencies.getSession(req.params.sessionId);
    if (!sess || !isSafePathSegment(sess.id)) {
      refuse(JSON.stringify(req.params.sessionId), 404, 'unknown session');
      return;
    }
    const typeVerdict = decideUploadType(req.headers['content-type'], req.headers['x-glimmervoid-upload-name']);
    if (!typeVerdict.ok) {
      refuse(sess.id, typeVerdict.status, typeVerdict.error);
      return;
    }
    if (!sess.hasLivePty) {
      refuse(sess.id, 409, 'session has no live terminal');
      return;
    }
    if (declaredBytes !== null && exceedsUploadCap(declaredBytes)) {
      refuse(sess.id, 413, UPLOAD_OVER_CAP_ERROR);
      req.resume();
      return;
    }

    const dir = sessionUploadsDirectory(sess.id);
    const filename = buildUploadFilename({
      now: clock.nowMs(),
      randomSuffix: crypto.randomBytes(4).toString('hex'),
      extension: typeVerdict.extension,
      isChatUpload: false,
    });
    const savedPath = path.join(dir, filename);
    let abortedBeforeReceive = false;
    const markAbortedBeforeReceive = () => { abortedBeforeReceive = true; };
    req.on('error', markAbortedBeforeReceive);
    fsp.mkdir(dir, { recursive: true, mode: 0o700 })
      .then(() => {
        if (abortedBeforeReceive || req.destroyed) {
          logger.warn(`[upload] session ${sess.id} refused: aborted before any bytes`);
          return;
        }
        req.off('error', markAbortedBeforeReceive);
        receiveUpload({ req, res, sess, dir, filename, savedPath, logger });
      })
      .catch(() => {
        logger.warn(`[upload] session ${sess.id} refused: could not create ${dir}`);
        if (!res.headersSent) res.status(500).json({ error: 'could not store the upload' });
      });
  });

  app.get('/upload/:sessionId/:filename', (req, res) => {
    const { sessionId, filename } = req.params;
    const imageMime = imageMimeForUploadFilename(filename);
    if (!imageMime || !isSafePathSegment(sessionId)) {
      res.status(404).end();
      return;
    }
    const savedPath = path.join(sessionUploadsDirectory(sessionId), filename);
    fsp.lstat(savedPath)
      .then((savedStat) => {
        if (!savedStat.isFile()) {
          res.status(404).end();
          return;
        }
        res.setHeader('Content-Type', imageMime);
        res.setHeader('Content-Length', String(savedStat.size));
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cache-Control', 'private, max-age=604800, immutable');
        pipeline(fs.createReadStream(savedPath), res, () => {});
      })
      .catch(() => {
        if (!res.headersSent) res.status(404).end();
      });
  });

  app.post(WHITEBOARD_ASSET_ROUTE, (req, res) => {
    const assets = dependencies.getWhiteboardAssets?.() ?? null;
    const name = path.basename(decodeHeaderText(req.headers['x-glimmervoid-upload-name']) ?? '');
    const answer = (status: number, body: Record<string, unknown>) => {
      if (!res.headersSent && !res.destroyed && !res.writableEnded) res.status(status).json(body);
    };
    const origin = req.headers.origin;
    if (origin && !decideOriginAllowed(origin, remote.allowedOrigins, { listenerPorts: listenerPortsFor(req.socket) })) {
      answer(403, { ok: false, error: 'origin not allowed' });
      req.resume();
      return;
    }
    if (!name) {
      answer(400, { ok: false, error: 'board media needs its file name in x-glimmervoid-upload-name' });
      req.resume();
      return;
    }
    if (!assets) {
      answer(503, { ok: false, error: 'boards are not ready yet' });
      req.resume();
      return;
    }
    void receiveBoardMedia({ req, res, assets, name }).then(
      (outcome) => outcome.ok ? answer(200, { ok: true, media: outcome.media }) : answer(outcome.status, { ok: false, error: outcome.error }),
      () => answer(500, { ok: false, error: `${name} could not be stored` }),
    );
  });

  app.get(`${WHITEBOARD_ASSET_ROUTE}/:filename`, (req, res) => {
    const servable = dependencies.getWhiteboardAssets?.()?.servableOf(req.params.filename) ?? null;
    if (!servable) {
      res.status(404).end();
      return;
    }
    serveBoardAsset(req, res, servable);
  });

  app.get(`${WHITEBOARD_ASSET_ROUTE}/:filename/:savedName`, (req, res) => {
    const servable = dependencies.getWhiteboardAssets?.()?.servableOf(req.params.filename) ?? null;
    const savedName = savableFileName(req.params.savedName);
    if (!servable || savedName === null) {
      res.status(404).end();
      return;
    }
    res.setHeader('Content-Disposition', inlineDispositionOf(savedName));
    serveBoardAsset(req, res, servable);
  });

  mountCustomSoundRoutes(app, { soundsDir: customSoundsDir });

  if (staticDir === null) return app;
  const servedClientDir = staticDir === 'auto' ? clientDir : staticDir;
  serveClientDir(app, servedClientDir);
  if (staticDir !== 'auto') return app;
  if (fs.existsSync(path.join(clientDir, 'index.html'))) return app;
  const dashboardBuildMissingHint = 'Dashboard build not found (dist/client). Run `npm run build` first, or use `npm run dev`.';
  console.error(dashboardBuildMissingHint);
  app.get('/', (_req, res) => {
    res.status(503).type('text').send(dashboardBuildMissingHint);
  });

  return app;
}

export { createAgentIngressApp, createBackendHttpApp, listenAgentIngressSocket, serveBoardPageFile };
export type { AgentIngressDependencies, BackendHttpDependencies };
