import { hookLaunch } from "../../server/runtime-paths.ts";
import { buildHookCommand } from "../core/hook-command-core.ts";
import type { InstalledHooks } from "../core/user-hooks-core.ts";

const RELAY_LAUNCH = hookLaunch("hook-relay");
const HOOK_TOOL_RELAY_LAUNCH = hookLaunch("hook-tool-relay");

interface CommandHook {
  type: "command";
  command: string;
}

interface SettingsHomeHookVocabulary {
  agentId: string;
  relayedEvents: readonly string[];
  saneYoloEvent: string;
  saneYoloFlavor: string;
  hookEntryFor(commandHook: CommandHook): unknown;
}

interface SettingsHomeHooks {
  hooksRefusal: string;
  expectedHooks(): string | null;
  describeInstalledHooks(): InstalledHooks;
}

function settingsHomeHooks({ agentId, relayedEvents, saneYoloEvent, saneYoloFlavor, hookEntryFor }: SettingsHomeHookVocabulary): SettingsHomeHooks {
  const hooksRefusal = `the hook relay path cannot be written into ${agentId} hooks`;

  function expectedHooks(): string | null {
    const hooksByEvent: Record<string, unknown[]> = {};
    for (const event of relayedEvents) {
      const command = buildHookCommand(RELAY_LAUNCH, event);
      if (!command) return null;
      hooksByEvent[event] = [hookEntryFor({ type: "command", command })];
    }
    const saneYoloCommand = buildHookCommand(HOOK_TOOL_RELAY_LAUNCH, "saneYolo", [saneYoloFlavor]);
    if (!saneYoloCommand) return null;
    hooksByEvent[saneYoloEvent] = [hookEntryFor({ type: "command", command: saneYoloCommand })];
    return JSON.stringify(hooksByEvent);
  }

  function describeInstalledHooks(): InstalledHooks {
    if (expectedHooks() === null) return { unavailableReason: hooksRefusal, isBestEffort: false };
    return { version: null, isBestEffort: false, hooks: [...relayedEvents.map((event) => ({ event, matcher: null, route: null })), { event: saneYoloEvent, matcher: null, route: "saneYolo" }] };
  }

  return { hooksRefusal, expectedHooks, describeInstalledHooks };
}

export { settingsHomeHooks };
