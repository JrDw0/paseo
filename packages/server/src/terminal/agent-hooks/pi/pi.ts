import type { AgentHookActivityState, AgentHookProvider } from "../agent-hook-installer.js";
import { PI_HOOK_EVENTS, createPiExtensionInstallStrategy } from "./pi-extension.js";

// `agent_settled` (not `agent_end`) is the finish signal: Pi can still auto-retry,
// auto-compact, or drain a queued follow-up after `agent_end`. `ui_prompt_*` fire
// around blocking `ctx.ui` dialogs, which is Pi's "waiting for the user" state.
const PI_EVENT_STATES: Record<string, AgentHookActivityState> = {
  agent_start: "running",
  agent_settled: "idle",
  ui_prompt_start: "needs-input",
  ui_prompt_end: "running",
};

export const piAgentHookProvider: AgentHookProvider = {
  id: "pi",
  events: PI_HOOK_EVENTS.map((event) => ({ event })),
  install: createPiExtensionInstallStrategy(),
  async resolveActivity({ event }) {
    return PI_EVENT_STATES[event] ?? null;
  },
};
