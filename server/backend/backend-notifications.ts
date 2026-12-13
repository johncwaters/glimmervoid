import type { WebSocket } from 'ws';
import { NotificationManager } from '../../notifications/notification-manager.ts';
import { createTelegramChannel, decideTelegramNotification } from '../../notifications/channels/telegram.ts';
import { createSlackChannel } from '../../notifications/channels/slack.ts';
import { createWebPushChannel } from '../../notifications/channels/web-push.ts';
import { createWebPush } from '../web-push/web-push.ts';
import { createTelegramInbound } from '../telegram-inbound.ts';
import { createWebNotificationChannel } from '../../notifications/channels/web-notification.ts';
import { createTelegramCompletionDefer } from '../../notifications/telegram-completion-defer.ts';
import { createTelegramDigest } from '../../notifications/telegram-digest.ts';
import { createTelegramOutbox } from '../../notifications/telegram-outbox.ts';
import type { Session } from '../../session/sessions.ts';
import type { ControlBroadcast, ControlConnectionHandler } from './backend-websockets.ts';
import type { OutcomeRecorder } from '../../shared/outcome-names.ts';
import { glimmervoidStatePath } from '../glimmervoid-state.ts';
import { sendTelegramMessage } from '../telegram-transport.ts';
import { telegramSetupWarning, telegramTestRefusal } from '../core/telegram-delivery-core.ts';
import type { TelegramDeliveryStatus } from '../../shared/contracts/control-messages.ts';
import type { NotificationContext } from '../../notifications/notification-manager.ts';
import { createHeartbeat } from '../ws-heartbeat.ts';
import { clock } from '../../shared/clock.ts';

const ESCALATION_INTERVAL_MS = 300000;
const DEFAULT_ALERT_GROUP_WINDOW_MS = 3000;
const DEFAULT_PHONE_ESCALATION_MS = 300000;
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
  controlWss: NotificationWsServer;
  onControlConnection: (handleConnection: ControlConnectionHandler) => void;
  viewerControlClientCount: () => number;
  dataWss: DataWsServer;
  transferWss: DataWsServer;
  broadcastControl: ControlBroadcast;
  recordOutcome?: OutcomeRecorder;
  isDeviceTrusted: (deviceId: string) => boolean;
  logger: Pick<Console, 'warn'>;
}

function createBackendNotifications(dependencies: BackendNotificationDependencies) {
  const {
    config, sessions, controlWss, onControlConnection, viewerControlClientCount,
    dataWss, transferWss, broadcastControl, recordOutcome = () => {}, isDeviceTrusted, logger,
  } = dependencies;
  const notificationManager = new NotificationManager({
    escalationIntervalMs: ESCALATION_INTERVAL_MS,
    alertGroupWindowMs: DEFAULT_ALERT_GROUP_WINDOW_MS,
    phoneEscalationMs: DEFAULT_PHONE_ESCALATION_MS,
    recordOutcome,
  });
  notificationManager.registerChannel('web', createWebNotificationChannel(broadcastControl));

  let lastTelegramFailure: TelegramDeliveryStatus['lastFailure'] = null;

  async function sendAndRecordTelegram(text: string): Promise<{ ok: boolean; error: string | null; isUnanswered?: boolean }> {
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

  const telegramOutbox = createTelegramOutbox({
    filePath: glimmervoidStatePath('telegram-outbox.json'),
    recordOutcome,
    send: (entry) => sendAndRecordTelegram(entry.text),
  });
  const telegramDigest = createTelegramDigest({ deliver: telegramOutbox.deliver, windowMs: DEFAULT_ALERT_GROUP_WINDOW_MS });
  const activeAgentCount = (sessionId: string) => sessions.get(sessionId)?.toSnapshot().activeAgents || 0;
  const sendTelegramNotification = createTelegramChannel({
    getConfig: () => config,
    getConnectionCount: viewerControlClientCount,
    getActiveAgentCount: activeAgentCount,
    getSessionName: (sessionId: string) => sessions.get(sessionId)?.name,
    getHeldAskId: (sessionId: string) => sessions.get(sessionId)?._conversationApproval?.requestId ?? null,
    outbox: telegramDigest,
    taggedOutbox: telegramOutbox,
  });
  const canTelegramEscalate = () => decideTelegramNotification({
    botToken: config.telegram?.botToken,
    chatId: config.telegram?.chatId,
    connectionCount: 0,
    phoneEscalation: true,
  }).send;

  const telegramCompletionDefer = createTelegramCompletionDefer({
    deliver: (sessionId: string, category: string, message: string, context?: Partial<NotificationContext>) => sendTelegramNotification(sessionId, category, message, context),
    onDeferredSend: (sessionId) => notificationManager.markPhoneReached(sessionId),
  });
  notificationManager.registerChannel('telegram', telegramCompletionDefer, {
    offDashboard: true,
    canEscalate: canTelegramEscalate,
  });
  void telegramOutbox.replay();

  const webPush = createWebPush({
    storePath: glimmervoidStatePath('web-push.json'),
    outboxPath: glimmervoidStatePath('web-push-outbox.json'),
    isDeviceTrusted,
    recordOutcome,
  });
  const webPushCompletionDefer = createTelegramCompletionDefer({
    deliver: createWebPushChannel({
      hasSubscriber: webPush.hasSubscriber,
      deliver: webPush.deliver,
      getConnectionCount: viewerControlClientCount,
      getActiveAgentCount: activeAgentCount,
      getSessionName: (sessionId: string) => sessions.get(sessionId)?.name,
    }),
    onDeferredSend: (sessionId) => notificationManager.markPhoneReached(sessionId),
  });
  notificationManager.registerChannel('web-push', webPushCompletionDefer, { offDashboard: true, canEscalate: webPush.hasSubscriber });
  void webPush.replay();
  const completionDefers = [telegramCompletionDefer, webPushCompletionDefer];
  const completionDefer = {
    noteStateChange(sessionId: string): void {
      for (const defer of completionDefers) defer.noteStateChange(sessionId);
    },
    recheck(sessionId: string): void {
      for (const defer of completionDefers) defer.recheck(sessionId);
    },
    destroy(): void {
      for (const defer of completionDefers) defer.destroy();
    },
  };

  const slack = createSlackChannel({
    getConfig: () => config,
    getConnectionCount: viewerControlClientCount,
    getActiveAgentCount: activeAgentCount,
    getSessionName: (sessionId: string) => sessions.get(sessionId)?.name,
  });
  notificationManager.registerChannel('slack', slack.slackChannel, { offDashboard: true, canEscalate: slack.canEscalate });

  const telegramInbound = createTelegramInbound({
    readConfig: () => ({
      botToken: config.telegram?.botToken ?? '',
      chatId: String(config.telegram?.chatId ?? ''),
      isAcceptingReplies: config.telegram?.acceptReplies === true,
    }),
    liveSessions: () => sessions.values(),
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
  dataWss.on('connection', (socket) => heartbeat.track(socket));
  transferWss.on('connection', (socket) => heartbeat.track(socket));
  heartbeat.start();
  const reviewSessions = new Map<string, Session>();
  const investigationSessions = new Map<string, Session>();
  notificationManager.on('notification-state-change', ({ session, from, to, event, category }) => {
    const liveSession = sessions.get(session);
    if (!liveSession) return;
    liveSession.recordNotifyDecision({ ts: clock.nowMs(), kind: 'notify-state', from, to, event, category });
  });

  function applySettings(): void {
    telegramInbound.noteConfigChanged();
  }

  return {
    applySettings,
    acknowledgeSeenAlert: (sessionId: string) => notificationManager.acknowledge(sessionId),
    heartbeat,
    investigationSessions,
    notificationManager,
    reviewSessions,
    completionDefer,
    webPush,
    telegramInbound,
    telegramDelivery: {
      status: telegramDeliveryStatus,
      sendTest: () => sendAndRecordTelegram(TELEGRAM_TEST_TEXT),
    },
    telegramOutbox: {
      ...telegramOutbox,
      idle: () => {
        void telegramDigest.flush();
        return telegramOutbox.idle();
      },
    },
  };
}

export { createBackendNotifications };
