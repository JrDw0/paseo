import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { isPlatform } from "../../../test-utils/platform.js";
import {
  agentHooksAreInstalled,
  installAgentHooks,
  resolveAgentHookConfigPath,
  uninstallAgentHooks,
} from "../agent-hook-installer.js";
import { PI_EXTENSION_SOURCE } from "./pi-extension.js";
import { piAgentHookProvider } from "./pi.js";

const temporaryDirs: string[] = [];
const originalEnv = { ...process.env };

afterEach(() => {
  process.env = { ...originalEnv };
  while (temporaryDirs.length > 0) {
    const dir = temporaryDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temporaryDirs.push(dir);
  return dir;
}

describe("Pi terminal agent hooks", () => {
  it("installs a self-contained Pi extension idempotently", () => {
    const configDir = createTempDir("paseo-pi-config-");

    const firstInstall = installAgentHooks(piAgentHookProvider, { configDir });
    const secondInstall = installAgentHooks(piAgentHookProvider, { configDir });

    expect(firstInstall.configPath).toBe(
      join(configDir, "extensions", "paseo-terminal-activity.js"),
    );
    expect(firstInstall.changed).toBe(true);
    expect(secondInstall.changed).toBe(false);
    expect(readFileSync(firstInstall.configPath, "utf8")).toBe(PI_EXTENSION_SOURCE);
    expect(agentHooksAreInstalled(piAgentHookProvider, { configDir })).toBe(true);
  });

  it("uninstalls the Pi extension file", () => {
    const configDir = createTempDir("paseo-pi-config-uninstall-");
    const configPath = resolveAgentHookConfigPath(piAgentHookProvider, { configDir });
    installAgentHooks(piAgentHookProvider, { configDir });

    const result = uninstallAgentHooks(piAgentHookProvider, { configDir });

    expect(result).toEqual({ configPath, changed: true });
    expect(existsSync(configPath)).toBe(false);
    expect(agentHooksAreInstalled(piAgentHookProvider, { configDir })).toBe(false);
  });

  it("prefers PI_CODING_AGENT_DIR over the home agent dir", () => {
    const homeDir = createTempDir("paseo-home-");
    const agentDir = createTempDir("paseo-pi-agent-override-");

    const configPath = resolveAgentHookConfigPath(piAgentHookProvider, {
      env: { PI_CODING_AGENT_DIR: agentDir },
      homeDir,
    });

    expect(configPath).toBe(join(agentDir, "extensions", "paseo-terminal-activity.js"));
  });

  it("installs into ~/.pi/agent/extensions by default", () => {
    const homeDir = createTempDir("paseo-home-");

    const configPath = resolveAgentHookConfigPath(piAgentHookProvider, { env: {}, homeDir });

    expect(configPath).toBe(
      join(homeDir, ".pi", "agent", "extensions", "paseo-terminal-activity.js"),
    );
  });

  it.each([
    ["agent_start", "running"],
    ["agent_settled", "idle"],
    ["ui_prompt_start", "needs-input"],
    ["ui_prompt_end", "running"],
  ] as const)("maps %s to %s", async (event, state) => {
    await expect(
      piAgentHookProvider.resolveActivity({ event, input: { read: async () => null } }),
    ).resolves.toBe(state);
  });

  it("resolves unknown events to nothing", async () => {
    await expect(
      piAgentHookProvider.resolveActivity({
        event: "tool_execution_start",
        input: { read: async () => null },
      }),
    ).resolves.toBeNull();
  });

  it("subscribes to every installed event", () => {
    for (const event of installedEventNames()) {
      expect(PI_EXTENSION_SOURCE).toContain(`"${event}"`);
    }
  });

  describe.skipIf(isPlatform("win32"))("installed extension", () => {
    it("reports agent and prompt events through the Paseo CLI in order", async () => {
      const { extension, handlers, logPath } = await loadInstalledExtension();

      await Promise.all([
        handlers.get("agent_start")?.(),
        handlers.get("ui_prompt_start")?.(),
        handlers.get("agent_settled")?.(),
      ]);

      expect(readHookLog(logPath)).toEqual([
        "start agent_start",
        "end agent_start",
        "start ui_prompt_start",
        "end ui_prompt_start",
        "start agent_settled",
        "end agent_settled",
      ]);
      // The subscription set is the provider's installed event set, nothing else.
      expect([...handlers.keys()].sort()).toEqual([...installedEventNames()].sort());
      expect(extension).toBeDefined();
    });

    it("stays inert outside Paseo terminals", async () => {
      const { handlers, logPath } = await loadInstalledExtension({ terminalId: "" });

      await handlers.get("agent_settled")?.();

      expect(readHookLog(logPath)).toEqual([]);
    });

    it("swallows a missing Paseo CLI instead of breaking the session", async () => {
      const { handlers } = await loadInstalledExtension({ hookCli: "/nonexistent/paseo" });

      await expect(handlers.get("agent_start")?.()).resolves.toBeUndefined();
    });
  });
});

function installedEventNames(): string[] {
  return piAgentHookProvider.events.map((definition) => definition.event);
}

interface InstalledExtension {
  extension: (pi: unknown) => void;
  handlers: Map<string, () => Promise<void>>;
  logPath: string;
}

// Node only treats `.mjs` as ESM outside a package with `"type": "module"`, and
// Pi discovers `.js` and `.ts` in its extensions dir. Same source, loadable name.
async function loadInstalledExtension(
  options: { terminalId?: string; hookCli?: string } = {},
): Promise<InstalledExtension> {
  const dir = createTempDir("paseo-pi-extension-");
  const extensionPath = join(dir, "paseo-terminal-activity.mjs");
  const logPath = join(dir, "hook.log");
  const hookCli = options.hookCli ?? createFakeHookCli(dir);
  writeFileSync(extensionPath, PI_EXTENSION_SOURCE, "utf8");

  process.env.PASEO_TERMINAL_ID = "terminalId" in options ? options.terminalId! : "terminal-1";
  process.env.PASEO_HOOK_CLI = hookCli;
  process.env.PASEO_HOOK_LOG = logPath;

  const module = (await import(pathToFileURL(extensionPath).href)) as {
    default: (pi: { on(event: string, handler: () => Promise<void>): void }) => void;
  };
  const handlers = new Map<string, () => Promise<void>>();
  module.default({
    on: (event, handler) => handlers.set(event, handler),
  });

  return { extension: module.default, handlers, logPath };
}

function createFakeHookCli(dir: string): string {
  const cliPath = join(dir, "fake-paseo");
  writeFileSync(
    cliPath,
    [
      "#!/bin/sh",
      'printf "start %s\\n" "$3" >> "$PASEO_HOOK_LOG"',
      "sleep 0.05",
      'printf "end %s\\n" "$3" >> "$PASEO_HOOK_LOG"',
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  return cliPath;
}

function readHookLog(logPath: string): string[] {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, "utf8")
    .split("\n")
    .filter((line) => line.length > 0);
}
