import './helpers/isolate-home.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  INITIAL_AGENT_WAITS_STATE,
  beginWaitsSync,
  closeWaitsState,
  decideWaitsFailureDisplay,
} from '../public/board-session/agent-waits-core.ts';

test('a sign-in or limit failure hides while Studio is closed and shows again once it reopens', () => {
  const closed = closeWaitsState(INITIAL_AGENT_WAITS_STATE);
  assert.deepEqual(decideWaitsFailureDisplay(closed, 'boom'), { shouldShow: false, message: null });
  assert.deepEqual(decideWaitsFailureDisplay(beginWaitsSync(closed), 'boom'), { shouldShow: true, message: 'boom' });
});
