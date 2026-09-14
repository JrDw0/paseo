import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import { DaemonConfigStore } from "./daemon-config-store.js";
import { loadPersistedConfig, savePersistedConfig } from "./persisted-config.js";
import type { PersistedConfig } from "./persisted-config.js";
import type { MutableDaemonConfig } from "@getpaseo/protocol/messages";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  tempDirs.length = 0;
});

// Host wording overrides live in the same block the Settings screen patches for
// models, so the store starts from what the daemon read off disk at startup.
function createPaseoHome(): string {
  const paseoHome = mkdtempSync(path.join(tmpdir(), "paseo-store-wording-"));
  tempDirs.push(paseoHome);
  // Reads once so config.json exists on disk.
  loadPersistedConfig(paseoHome);
  return paseoHome;
}

function createPaseoHomeWithHostWording(): string {
  const paseoHome = createPaseoHome();
  savePersistedConfig(paseoHome, {
    version: 1,
    agents: {
      metadataGeneration: {
        providers: [{ provider: "claude" }],
        title: { instructions: "用简体中文生成标题。" },
        commitMessage: { instructions: "Follow Conventional Commits." },
      },
    },
  });
  return paseoHome;
}

function createStore(paseoHome: string): DaemonConfigStore {
  const metadataGeneration = loadPersistedConfig(paseoHome).agents?.metadataGeneration;
  const initial: MutableDaemonConfig = {
    relay: { enabled: false },
    mcp: { injectIntoAgents: false },
    browserTools: { enabled: false },
    providers: {},
    metadataGeneration: {
      ...metadataGeneration,
      providers: metadataGeneration?.providers ?? [],
    },
    autoArchiveAfterMerge: false,
    enableTerminalAgentHooks: false,
    appendSystemPrompt: "",
  };
  return new DaemonConfigStore(paseoHome, initial);
}

// Mirrors how bootstrap.ts resolves `agents.metadataGeneration` into the mutable
// config, which is what decides whether reload treats wording as reloadable.
function createReloadableStore(paseoHome: string): DaemonConfigStore {
  const resolve = (source: PersistedConfig): MutableDaemonConfig => ({
    relay: { enabled: false },
    mcp: { injectIntoAgents: false },
    browserTools: { enabled: false },
    providers: {},
    metadataGeneration: {
      ...source.agents?.metadataGeneration,
      providers: source.agents?.metadataGeneration?.providers ?? [],
    },
    autoArchiveAfterMerge: false,
    enableTerminalAgentHooks: false,
    appendSystemPrompt: "",
  });
  return new DaemonConfigStore(paseoHome, resolve(loadPersistedConfig(paseoHome)), undefined, {
    reloadSource: {
      resolve: (next) => ({ mutable: resolve(next), overrideControlledPaths: [] }),
    },
  });
}

describe("DaemonConfigStore host metadata wording", () => {
  test("patching metadata models keeps the wording overrides on disk", () => {
    const paseoHome = createPaseoHomeWithHostWording();
    const store = createStore(paseoHome);

    store.patch({ metadataGeneration: { providers: [{ provider: "opencode" }] } });

    const metadata = loadPersistedConfig(paseoHome).agents?.metadataGeneration;
    expect(metadata?.providers).toEqual([{ provider: "opencode" }]);
    expect(metadata?.title?.instructions).toBe("用简体中文生成标题。");
    expect(metadata?.commitMessage?.instructions).toBe("Follow Conventional Commits.");
    expect(store.get().metadataGeneration?.title?.instructions).toBe("用简体中文生成标题。");
  });

  test("removing a provider keeps the wording overrides on disk", () => {
    const paseoHome = createPaseoHomeWithHostWording();
    const store = createStore(paseoHome);

    store.patch({ removeProviders: ["claude"] });

    const metadata = loadPersistedConfig(paseoHome).agents?.metadataGeneration;
    expect(metadata?.providers ?? []).toEqual([]);
    expect(metadata?.title?.instructions).toBe("用简体中文生成标题。");
  });

  test("reload applies new host wording without a restart", () => {
    const paseoHome = createPaseoHome();
    const store = createReloadableStore(paseoHome);

    const previous = loadPersistedConfig(paseoHome);
    savePersistedConfig(paseoHome, {
      ...previous,
      agents: {
        ...previous.agents,
        metadataGeneration: { title: { instructions: "用简体中文生成标题。" } },
      },
    });

    const result = store.reload();

    expect(result.appliedPaths).toContain("agents.metadataGeneration");
    expect(result.restartRequiredPaths).toEqual([]);
    expect(store.get().metadataGeneration?.title?.instructions).toBe("用简体中文生成标题。");
  });
});
