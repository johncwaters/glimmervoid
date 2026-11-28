import '../helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { decideExitTransition } from '../../session/core/exit-transition.ts';
import { GUARDS, TRANSITIONS } from '../../session/core/state-machine.ts';
import { KILLABLE_STATES, STATES } from '../../shared/states.ts';
import type { SessionState } from '../../shared/states.ts';

type SessionTransitionTable = typeof TRANSITIONS;

const KILLABLE_STATES_WITH_NO_EXIT_TO_HANDLE = new Map<SessionState, string>([
  [STATES.INITIALIZING, 'the spawn and its spawn_success transition run in one synchronous stretch, so no exit is handled there'],
]);

const EXIT_CODES = [0, 1];
const FIRST_OUTPUT_ARRIVALS = [true, false];
const STOP_REASONS = [null, 'the agent failed at prompt: stopped'];

function exitsThatStrandASession(table: SessionTransitionTable, guardedEvents: readonly string[]): string[] {
  const statesHoldingAnAgentProcess = KILLABLE_STATES.filter((state) => !KILLABLE_STATES_WITH_NO_EXIT_TO_HANDLE.has(state));
  const strandingExits = new Set<string>();
  for (const state of statesHoldingAnAgentProcess) {
    for (const exitCode of EXIT_CODES) {
      for (const receivedFirstOutput of FIRST_OUTPUT_ARRIVALS) {
        for (const stopReason of STOP_REASONS) {
          const { event } = decideExitTransition(state, exitCode, null, receivedFirstOutput, stopReason);
          if (!(event in table[state])) strandingExits.add(`${state} has no row for ${event}`);
          if (KILLABLE_STATES.includes(table[state][event])) strandingExits.add(`${state} stays killable on ${event}, landing in ${table[state][event]}`);
          if (guardedEvents.includes(event)) strandingExits.add(`${event} has a guard that can refuse the exit`);
        }
      }
    }
  }
  return [...strandingExits];
}

test('every exit the exit core decides for a state holding an agent process moves the session out of its killable states', () => {
  assert.deepEqual(exitsThatStrandASession(TRANSITIONS, Object.keys(GUARDS)), []);
});

test('an exit with no row, a row that lands in a killable state, and a guarded exit are each reported', () => {
  const startingRowsWithoutCleanExit = Object.fromEntries(
    Object.entries(TRANSITIONS[STATES.STARTING]).filter(([event]) => event !== 'process_exit_ok'),
  );
  const strandingTable: SessionTransitionTable = {
    ...TRANSITIONS,
    [STATES.STARTING]: startingRowsWithoutCleanExit,
    [STATES.RUNNING]: { ...TRANSITIONS[STATES.RUNNING], process_exit_fail: STATES.RUNNING },
  };
  assert.deepEqual(exitsThatStrandASession(strandingTable, ['process_exit']).sort(), [
    'RUNNING stays killable on process_exit_fail, landing in RUNNING',
    'STARTING has no row for process_exit_ok',
    'process_exit has a guard that can refuse the exit',
  ]);
});
