import path from 'node:path';
import type { WebSocket } from 'ws';
import { NotificationManager } from '../../notifications/notification-manager.ts';
import { createTelegramTargets } from '../../notifications/channels/telegram.ts';
import { createSlackTargets } from '../../notifications/channels/slack.ts';
import { createWebPushTargets } from '../../notifications/channels/web-push.ts';
import { createWebPush } from '../web-push/web-push.ts';
import { createTelegramInbound } from '../telegram-inbound.ts';
import { createWebNotificationChannel } from '../../notifications/channels/web-notification.ts';
import { createPhoneAlerts } from '../../notifications/phone-alerts.ts';
import { getAdapter } from '../../session/adapters/index.ts';
import type { Session } from '../../session/sessions.ts';
import { createLinkedSessions } from '../machines/linked-sessions.ts';
import type { MachineWiring } from '../machines/machine-wiring.ts';
import type { ControlBroadcast, ControlConnectionHandler } from './backend-websockets.ts';
import type { OutcomeRecorder } from '../../shared/outcome-names.ts';
import { glimmervoidStatePath } from '../glimmervoid-state.ts';
import { sendTelegramMessage } from '../telegram-transport.ts';
import type { SendTelegramResult } from '../telegram-transport.ts';
import { telegramSetupWarning, telegramTestRefusal } from '../core/telegram-delivery-core.ts';
import type { TelegramDeliveryStatus } from '../../shared/contracts/control-messages.ts';
import { createHeartbeat } from '../ws-heartbeat.ts';
import { clock } from '../../shared/clock.ts';

const ESCALATION_INTERVAL_MS = 300000;
const DEFAULT_ALERT_GROUP_WINDOW_MS = 3000;
const TELEGRAM_TEST_TEXT = 'Glimmervoid test message. Session notifications reach this chat.';

interface NotificationConfig {
  telegram?: { botToken?: string; chatId?: string; acceptReplies?: boolean } | null;
  slack?: { webhookUrl?: string } | null;
}

interface NotificationWsServer {
  clients: ReadonlySet<WebSocket>;
}

interface DataWsServer extends NotificationWsServer {
  on(event: 'connection', listener: (socket: WebSocket) => void): unknown;
}

interface BackendNotificationDependencies {
  config: NotificationConfig;
  sessions: Map<string, Session>;
  linkedMachines: Pick<MachineWiring, 'childMachines' | 'hasActiveAgents' | 'noteNotificationChange' | 'snapshotMessage'>;
  controlWss: NotificationWsServer;
  onControlConnection: (handleConnection: ControlConnectionHandler) => void;
  dataWss: DataWsServer;
  transferWss: DataWsServer;
  broadcastControl: ControlBroadcast;
  recordOutcome?: OutcomeRecorder;
  isDeviceTrusted: (deviceId: string) => boolean;
  onPushFailureChanged: () => void;
  logger: Pick<Console, 'warn'>;
}

function createBackendNotifications(dependencies: BackendNotificationDependencies) {
  const {
    config, sessions, linkedMachines, controlWss, onControlConnection,
    dataWss, transferWss, broadcastControl, recordOutcome = () => {}, isDeviceTrusted, onPushFailureChanged, logger,
  } = dependencies;
  let lastTelegramFailure: TelegramDeliveryStatus['lastFailure'] = null;

  async function sendAndRecordTelegram(text: string): Promise<SendTelegramResult> {
    const botToken = config.telegram?.botToken ?? '';
    const chatId = config.telegram?.chatId ?? '';
    const refusal = telegramTestRefusal({ botToken, chatId });
    if (refusal) return { ok: false, error: refusal };
    const sendResult = await sendTelegramMessage({ botToken, chatId, text, tag: 'channel:telegram' });
    lastTelegramFailure = sendResult.ok ? null : { message: sendResult.error ?? 'The send failed.', failedAt: clock.nowMs() };
    return sendResult;
  }

  function telegramDeliveryStatus(): TelegramDeliveryStatus {
    return {
      setupWarning: telegramSetupWarning({
        botToken: config.telegram?.botToken,
        chatId: config.telegram?.chatId,
      }),
      lastFailure: lastTelegramFailure,
    };
  }

  const linkedSessions = createLinkedSessions(linkedMachines);
  const telegramTargets = createTelegramTargets({
    getConfig: () => config.telegram,
    getHeldAskId: (sessionId) => sessions.get(sessionId)?._conversationApproval?.requestId ?? linkedSessions.heldAskIdOf(sessionId),
    send: sendAndRecordTelegram,
    recordOutcome,
  });
  const slackTargets = createSlackTargets(() => config.slack?.webhookUrl);
  const webPush = createWebPush({ storePath: glimmervoidStatePath('web-push.json'), isDeviceTrusted, onFailureChanged: onPushFailureChanged });
  const webPushTargets = createWebPushTargets({
    webPush,
    getSession: (sessionId) => {
      const session = sessions.get(sessionId);
      if (!session) return undefined;
      const projectName = (session.workspaceRepos ?? [session.path]).map((repoPath) => path.basename(repoPath)).join(', ');
      return { name: session.name, projectName, agentLabel: getAdapter(session.agentId)?.label ?? session.agentId };
    },
    recordOutcome,
  });
  const phoneAlerts = createPhoneAlerts({
    filePath: glimmervoidStatePath('phone-alerts.json'),
    targets: () => [...telegramTargets(), ...slackTargets(), ...webPushTargets()],
    isHeld: ({ sessionId, category }) => category === 'complete' && ((sessions.get(sessionId)?.toSnapshot().activeAgents ?? 0) > 0 || linkedMachines.hasActiveAgents(sessionId)),
  });
  const notificationManager = new NotificationManager({
    escalationIntervalMs: ESCALATION_INTERVAL_MS,
    alertGroupWindowMs: DEFAULT_ALERT_GROUP_WINDOW_MS,
    phoneAlerts,
    recordOutcome,
  });
  notificationManager.registerChannel('web', createWebNotificationChannel(broadcastControl));

  const telegramInbound = createTelegramInbound({
    readConfig: () => ({
      botToken: config.telegram?.botToken ?? '',
      chatId: String(config.telegram?.chatId ?? ''),
      isAcceptingReplies: config.telegram?.acceptReplies === true,
    }),
    liveSessions: () => sessions.values(),
    linkedSessions,
    replyInChat: (text) => sendAndRecordTelegram(text),
    onLastingRefusal: (message) => { lastTelegramFailure = { message, failedAt: clock.nowMs() }; },
    logger,
  });
  telegramInbound.start();

  const heartbeat = createHeartbeat({ servers: [controlWss, dataWss, transferWss] });
  onControlConnection((socket) => {
    socket.on('error', (error) => {
      logger.warn(`[control-ws] Error: ${error.message}`);
    });
    heartbeat.track(socket);
  });
  for (const server of [dataWss, transferWss]) server.on('connection', (socket) => heartbeat.track(socket));
  heartbeat.start();
  const reviewSessions = new Map<string, Session>();
  const investigationSessions = new Map<string, Session>();
  notificationManager.on('notification-state-change', ({ session, from, to, event, category, agentNote }) => {
    linkedMachines.noteNotificationChange({ session, event, category, agentNote });
    sessions.get(session)?.recordNotifyDecision({ ts: clock.nowMs(), kind: 'notify-state', from, to, event, category });
  });

  function applySettings(): void {
    telegramInbound.noteConfigChanged();
    phoneAlerts.retryRefused();
  }

  return {
    applySettings,
    acknowledgeSeenAlert: (sessionId: string) => notificationManager.acknowledge(sessionId),
    heartbeat,
    investigationSessions,
    notificationManager,
    reviewSessions,
    phoneAlerts,
    webPush,
    telegramInbound,
    telegramDelivery: {
      status: telegramDeliveryStatus,
      sendTest: () => sendAndRecordTelegram(TELEGRAM_TEST_TEXT),
    },
  };
}

export { createBackendNotifications };
