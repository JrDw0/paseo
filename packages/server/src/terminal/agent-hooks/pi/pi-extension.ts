import type { AgentHookPluginFileInstallStrategy } from "../agent-hook-installer.js";

// Pi has no command hooks, so this provider installs a global Pi extension at
// $PI_CODING_AGENT_DIR/extensions/ (default `~/.pi/agent/extensions/`). Pi
// discovers `.js` and `.ts` files there and hot-reloads them with `/reload`.
// Keep this file free of third-party imports: extensions resolve packages from
// the Pi runtime, and node: builtins are the only guaranteed imports.
export const PI_HOOK_EVENTS = [
  "agent_start",
  "agent_settled",
  "ui_prompt_start",
  "ui_prompt_end",
] as const;

export const PI_EXTENSION_SOURCE = `import { spawn } from "node:child_process";

const HOOK_EVENTS = ${JSON.stringify(PI_HOOK_EVENTS)};

let pendingHook = Promise.resolve();

function reportToPaseo(event) {
  if (!HOOK_EVENTS.includes(event)) return pendingHook;
  if (!process.env.PASEO_TERMINAL_ID) return pendingHook;

  const command = process.env.PASEO_HOOK_CLI || "paseo";
  // Pi dispatches these handlers without awaiting them, so reports are
  // serialized: a stale running report must not land after the idle one.
  pendingHook = pendingHook.then(
    () =>
      new Promise((resolve) => {
        let child;
        try {
          child = spawn(command, ["hooks", "pi", event], { stdio: "ignore" });
        } catch {
          resolve();
          return;
        }
        child.on("error", () => resolve());
        child.on("close", () => resolve());
      }),
  );
  return pendingHook;
}

export default function (pi) {
  // Unknown event names are registered but never emitted, so a Pi binary older
  // than these events simply reports nothing.
  for (const event of HOOK_EVENTS) {
    pi.on(event, () => reportToPaseo(event));
  }
}
`;

export function createPiExtensionInstallStrategy(): AgentHookPluginFileInstallStrategy {
  return {
    kind: "plugin-file",
    configDir: ".pi/agent",
    configFile: "extensions/paseo-terminal-activity.js",
    configDirEnvOverride: "PI_CODING_AGENT_DIR",
    hookMarker: "paseo hooks pi",
    source: PI_EXTENSION_SOURCE,
  };
}
