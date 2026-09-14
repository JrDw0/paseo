import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import { loadPersistedConfig, savePersistedConfig } from "./persisted-config.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  tempDirs.length = 0;
});

function createPaseoHome(): string {
  const paseoHome = mkdtempSync(path.join(tmpdir(), "paseo-home-metadata-"));
  tempDirs.push(paseoHome);
  loadPersistedConfig(paseoHome);
  return paseoHome;
}

describe("agents.metadataGeneration host wording", () => {
  test("parses the same key shape a repo uses in paseo.json", () => {
    const paseoHome = createPaseoHome();

    savePersistedConfig(paseoHome, {
      version: 1,
      agents: {
        metadataGeneration: {
          providers: [{ provider: "claude", model: "claude-haiku-4-5-20251001" }],
          title: { instructions: "用简体中文生成标题。" },
          branchName: { instructions: "<type>/<scope>-<short-desc>" },
          commitMessage: { instructions: "Follow Conventional Commits." },
          pullRequest: { instructions: "正文包含 Testing 段落。" },
        },
      },
    });

    const config = loadPersistedConfig(paseoHome);
    const metadata = config.agents?.metadataGeneration;

    expect(metadata?.title?.instructions).toBe("用简体中文生成标题。");
    expect(metadata?.branchName?.instructions).toBe("<type>/<scope>-<short-desc>");
    expect(metadata?.commitMessage?.instructions).toBe("Follow Conventional Commits.");
    expect(metadata?.pullRequest?.instructions).toBe("正文包含 Testing 段落。");
    expect(metadata?.providers).toEqual([
      { provider: "claude", model: "claude-haiku-4-5-20251001" },
    ]);
  });

  test("still rejects an unknown key so a typo cannot silently disable the override", () => {
    const paseoHome = createPaseoHome();

    expect(() =>
      savePersistedConfig(paseoHome, {
        version: 1,
        agents: {
          metadataGeneration: { titles: { instructions: "typo" } },
        },
      }),
    ).toThrow(/agents\.metadataGeneration/);
  });
});
