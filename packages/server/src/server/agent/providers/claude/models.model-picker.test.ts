import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createTestLogger } from "../../../../test-utils/test-logger.js";
import { ClaudeAgentClient } from "./agent.js";
import { getClaudeModels } from "./models.js";

const createdClaudeConfigDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    createdClaudeConfigDirs.map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
  createdClaudeConfigDirs.length = 0;
});

async function catalogFor(settings: unknown) {
  const configDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-claude-model-picker-"));
  createdClaudeConfigDirs.push(configDir);
  await fs.writeFile(path.join(configDir, "settings.json"), JSON.stringify(settings, null, 2));

  const client = new ClaudeAgentClient({
    logger: createTestLogger(),
    resolveVersion: async () => "2.1.293",
    runtimeSettings: { env: { CLAUDE_CONFIG_DIR: configDir } },
    discoverModels: async () => [],
  });
  const { models } = await client.fetchCatalog({
    scope: "workspace",
    cwd: configDir,
    force: false,
  });
  return models;
}

describe("claude modelPicker options", () => {
  it("uses modelPicker.options as the whole list when replaceBuiltInOptions is set", async () => {
    // Shape written by cc switch in aggregate mode, which is what `claude /model` renders.
    const models = await catalogFor({
      model: "ccs-claude-newapi--deepseek-v4.1-flash[1M]",
      env: {
        ANTHROPIC_MODEL: "ccs-claude-newapi--deepseek-v4.1-flash[1M]",
        ANTHROPIC_DEFAULT_SONNET_MODEL: "ccs-claude-timi-cc--claude-opus-5-5[1M]",
        ANTHROPIC_DEFAULT_HAIKU_MODEL: "ccs-claude-newapi--qwen3.8-flash-next",
      },
      modelPicker: {
        replaceBuiltInOptions: true,
        options: [
          {
            value: "claude-ccs-claude-newapi--deepseek-v4.1-flash[1M]",
            label: "deepseek-v4.1-flash（yuanjing）",
            description: "deepseek-v4.1-flash · 1M",
            model: "ccs-claude-newapi--deepseek-v4.1-flash[1M]",
          },
          {
            value: "claude-ccs-claude-timi-cc--claude-opus-5-5[1M]",
            label: "claude-opus-5-5（TiMi CC）",
            description: "claude-opus-5-5 · 1M",
            model: "ccs-claude-timi-cc--claude-opus-5-5[1M]",
          },
        ],
      },
    });

    expect(models.map((model) => model.id)).toEqual([
      "ccs-claude-newapi--deepseek-v4.1-flash[1M]",
      "ccs-claude-timi-cc--claude-opus-5-5[1M]",
    ]);
    expect(models.map((model) => model.label)).toEqual([
      "deepseek-v4.1-flash（yuanjing）",
      "claude-opus-5-5（TiMi CC）",
    ]);
    // The manifest, the `model` slot and the `env` slots all lose to the picker list.
    const manifestIds = new Set(getClaudeModels().map((model) => model.id));
    expect(models.some((model) => manifestIds.has(model.id))).toBe(false);
  });

  it("attaches thinking options to picker entries the manifest does not know", async () => {
    const models = await catalogFor({
      modelPicker: {
        replaceBuiltInOptions: true,
        options: [
          { model: "glm-5.1", label: "glm-5.1（bigmodel）", description: "glm-5.1 · 200K" },
          { model: "claude-haiku-5-5", label: "claude-haiku-5-5（TiMi CC）" },
        ],
      },
    });

    // A custom id gets the custom-model ladder, a manifest id keeps its own.
    expect(models[0]?.thinkingOptions?.map((option) => option.id)).toEqual([
      "low",
      "medium",
      "high",
      "max",
    ]);
    expect(models[1]?.thinkingOptions?.map((option) => option.id)).toContain("xhigh");
  });

  it("appends options after the manifest when replaceBuiltInOptions is not set", async () => {
    const manifest = await catalogFor({});
    const models = await catalogFor({
      env: { ANTHROPIC_DEFAULT_HAIKU_MODEL: "glm-5.1" },
      modelPicker: {
        options: [
          { model: "glm-5.1", label: "glm-5.1（bigmodel）", description: "glm-5.1 · 200K" },
        ],
      },
    });

    expect(models.slice(0, manifest.length).map((model) => model.id)).toEqual(
      manifest.map((model) => model.id),
    );
    // The picker entry wins the id, so the env slot naming the same model adds nothing.
    const appended = models.slice(manifest.length);
    expect(appended.map(({ id, label, description }) => ({ id, label, description }))).toEqual([
      {
        id: "glm-5.1",
        label: "glm-5.1（bigmodel）",
        description: "glm-5.1 · 200K",
      },
    ]);
    // The composer's effort selector needs a ladder on every configured model, so
    // this one carries the custom-model options. Asserted by presence here; the
    // ladder's contents belong to the effort policy, not to the picker reader.
    expect(appended[0]?.thinkingOptions?.length).toBeGreaterThan(0);
  });

  it("skips malformed options", async () => {
    const models = await catalogFor({
      modelPicker: {
        replaceBuiltInOptions: true,
        options: [
          { model: "glm-5.1", label: "glm-5.1（bigmodel）" },
          "glm-5",
          { model: "  " },
          { label: "no model field" },
          { model: "glm-5.1" },
        ],
      },
    });

    expect(models.map((model) => model.id)).toEqual(["glm-5.1"]);
  });

  it("ignores a modelPicker block that is not an object", async () => {
    const manifest = await catalogFor({});
    const models = await catalogFor({ modelPicker: "glm-5.1" });

    expect(models.map((model) => model.id)).toEqual(manifest.map((model) => model.id));
  });

  it("falls back to appending when replaceBuiltInOptions has no usable options", async () => {
    const manifest = await catalogFor({});
    const models = await catalogFor({
      env: { ANTHROPIC_DEFAULT_OPUS_MODEL: "glm-5.1" },
      modelPicker: { replaceBuiltInOptions: true, options: [] },
    });

    expect(models.map((model) => model.id)).toEqual([
      ...manifest.map((model) => model.id),
      "glm-5.1",
    ]);
  });
});
