import { z } from 'zod';

const ORDER_PREFIX = 'order ';

const VERBS = ['spawn', 'send', 'close'] as const;
const SIGNALS = ['SIGKILL', 'SIGTERM'] as const;
const PLACES = [
  { childMachine: 'home', killedMachine: 'home' },
  { childMachine: 'linked', killedMachine: 'home' },
  { childMachine: 'linked', killedMachine: 'linked' },
] as const;
const KILLED_AT_ANSWER_SHARE = 0.4;
const READS_A_KILL_MAY_REPEAT = Object.freeze({ SIGKILL: 1, SIGTERM: 0 });
const LATEST_KILL_STEP_BY_VERB = Object.freeze({ spawn: 12, send: 10, close: 4 });

type MachineRole = 'home' | 'linked';

const AgentStep = z.strictObject({
  sessionId: z.string(),
  conversationId: z.string(),
  step: z.enum(['launched', 'prompted', 'read', 'reporting', 'reported', 'stopped', 'failed']),
  text: z.string(),
  pid: z.number().int().positive(),
});
type AgentStep = z.infer<typeof AgentStep>;

interface ChaosRound {
  number: number;
  verb: (typeof VERBS)[number];
  childMachine: MachineRole;
  killedMachine: MachineRole;
  killAfterSteps: number | null;
  signal: (typeof SIGNALS)[number];
}

interface RoundOutcome {
  childId: string | null;
  childName: string;
  brief: string;
  order: string;
  isAnswered: boolean;
  signal: ChaosRound['signal'];
  killedMachine: MachineRole;
  relaunchedIds: readonly string[];
  listedNames: readonly string[];
  steps: readonly AgentStep[];
  leadId: string;
}

function reportOf(order: string): string {
  return `done with ${order}`;
}

function planRound(number: number, nextRandom: () => number): ChaosRound {
  const pick = <Choice>(choices: readonly Choice[]): Choice => choices[Math.floor(nextRandom() * choices.length)];
  const verb = pick(VERBS);
  const isKilledAtAnswer = nextRandom() < KILLED_AT_ANSWER_SHARE;
  const killAfterSteps = Math.floor(nextRandom() * (LATEST_KILL_STEP_BY_VERB[verb] + 1));
  return { number, verb, ...pick(PLACES), killAfterSteps: isKilledAtAnswer ? null : killAfterSteps, signal: pick(SIGNALS) };
}

function describeRound({ number, verb, childMachine, killedMachine, killAfterSteps, signal }: ChaosRound): string {
  return `round ${number}: ${verb} a session on ${childMachine}, ${signal} to ${killedMachine} ${killAfterSteps === null ? 'at the answer' : `after ${killAfterSteps} steps`}`;
}

function countOf(steps: readonly AgentStep[], step: AgentStep['step'], isMatch: (candidate: AgentStep) => boolean): number {
  return steps.filter((candidate) => candidate.step === step && isMatch(candidate)).length;
}

function brokenSpawnPromises({ childId, childName, brief, isAnswered, listedNames, steps }: RoundOutcome): string[] {
  const listedCount = listedNames.filter((name) => name === childName).length;
  const briefedCount = countOf(steps, 'prompted', ({ text }) => text.includes(brief));
  return [
    ...(isAnswered && listedCount !== 1 ? [`an answered spawn is listed ${listedCount} times`] : []),
    ...(!isAnswered && listedCount > 1 ? [`an unanswered spawn is listed ${listedCount} times`] : []),
    ...(childId !== null && briefedCount !== 1 ? [`its brief was taken ${briefedCount} times`] : []),
  ];
}

function brokenSendPromises({ childId, order, isAnswered, signal, steps, leadId }: RoundOutcome): string[] {
  const repeatableReadCount = READS_A_KILL_MAY_REPEAT[signal];
  const readCount = countOf(steps, 'read', ({ sessionId, text }) => sessionId === childId && text === order);
  const attemptCount = countOf(steps, 'reporting', ({ text }) => text === reportOf(order));
  const acceptedCount = countOf(steps, 'reported', ({ text }) => text === reportOf(order));
  const reportReadCount = countOf(steps, 'read', ({ sessionId, text }) => sessionId === leadId && text === reportOf(order));
  return [
    ...(isAnswered && readCount === 0 ? ['an answered send was never read'] : []),
    ...(readCount > 1 + repeatableReadCount ? [`a send was read ${readCount} times`] : []),
    ...(acceptedCount > 0 && reportReadCount === 0 ? ['an accepted report never reached the lead'] : []),
    ...(reportReadCount > attemptCount + repeatableReadCount ? [`a report sent ${attemptCount} times was read ${reportReadCount} times`] : []),
  ];
}

function brokenClosePromises({ childName, isAnswered, listedNames }: RoundOutcome): string[] {
  return isAnswered && listedNames.includes(childName) ? ['an answered close came back'] : [];
}

const BROKEN_PROMISES_BY_VERB = Object.freeze({ spawn: brokenSpawnPromises, send: brokenSendPromises, close: brokenClosePromises });

function brokenCrashPromises(verb: ChaosRound['verb'], { childId, signal, killedMachine, relaunchedIds, leadId }: RoundOutcome): string[] {
  if (signal !== 'SIGKILL') return [];
  const wasChildSettled = verb !== 'spawn';
  return [
    ...(killedMachine === 'home' && relaunchedIds.includes(leadId) ? ['a crash launched the lead again'] : []),
    ...(wasChildSettled && childId !== null && relaunchedIds.includes(childId) ? ['a crash launched the session again'] : []),
  ];
}

function brokenPromises(verb: ChaosRound['verb'], outcome: RoundOutcome): string[] {
  const returnedNames = outcome.listedNames.filter((name) => name !== outcome.childName);
  return [...BROKEN_PROMISES_BY_VERB[verb](outcome), ...brokenCrashPromises(verb, outcome), ...returnedNames.map((name) => `${name} is listed again, though an earlier round closed it`)];
}

export { AgentStep, brokenPromises, describeRound, ORDER_PREFIX, planRound, reportOf };
export type { ChaosRound, MachineRole, RoundOutcome };
