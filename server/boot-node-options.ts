import { scrubProfilerNodeOptions } from '../session/core/spawn-env.ts';

let nodeOptionsAtBoot: string | undefined;

export function keepProfilerNodeOptionsFromChildren(): void {
  nodeOptionsAtBoot = process.env.NODE_OPTIONS;
  scrubProfilerNodeOptions(process.env);
}

export function withBootNodeOptions(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (nodeOptionsAtBoot === undefined) return env;
  return { ...env, NODE_OPTIONS: nodeOptionsAtBoot };
}
