import './helpers/isolate-home.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import type { AgentModelCatalog, AgentSetup } from '../shared/contracts/agent-models.ts';
import { applyModelPickerQuery, decideModelFindKeydown, openModelPickerState } from '../public/chat/model-picker-core.ts';

const OPENROUTER_MODEL_ID = 'vendor/listed-model';

const CATALOG_WITH_OPENROUTER_MODEL: AgentModelCatalog = {
  agents: [],
  openrouter: {
    error: null,
    checkedAt: 0,
    models: [{ id: OPENROUTER_MODEL_ID, label: 'Listed model', aliases: [], isDefault: false, options: [] }],
  },
};

const NON_OPENROUTER_SETUP: AgentSetup = { agent: 'antigravity', provider: 'native', model: null, options: [], instructions: '' };

test('an agent that cannot run on OpenRouter picks a typed OpenRouter id as a native typed id', () => {
  const typedState = applyModelPickerQuery(openModelPickerState(CATALOG_WITH_OPENROUTER_MODEL, NON_OPENROUTER_SETUP), OPENROUTER_MODEL_ID);
  assert.deepEqual(decideModelFindKeydown(typedState, 'Enter', false), { kind: 'pick-typed', provider: 'native', modelId: OPENROUTER_MODEL_ID });
});
