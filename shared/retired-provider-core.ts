import { isRecord } from './coerce.ts';

function dropRetiredProvider(setup: unknown): 'openrouter' | 'other' | null {
  if (!isRecord(setup) || !Object.hasOwn(setup, 'provider')) return null;
  const wasOpenRouter = setup.provider === 'openrouter';
  delete setup.provider;
  if (!wasOpenRouter) return 'other';
  setup.model = null;
  setup.options = [];
  return 'openrouter';
}

export { dropRetiredProvider };
