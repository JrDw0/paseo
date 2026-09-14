import { describe, expect, test, vi } from "vitest";

import type { AgentManager } from "./agent/agent-manager.js";
import type { StructuredAgentGenerationWithFallbackOptions } from "./agent/agent-response-loop.js";
import { generateBranchNameFromFirstAgentContext } from "./worktree-branch-name-generator.js";

function createLogger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

function createStructuredGenerator(result: { title: string; branch: string }) {
  const calls: StructuredAgentGenerationWithFallbackOptions<unknown>[] = [];

  async function generateStructured<T>(
    options: StructuredAgentGenerationWithFallbackOptions<T>,
  ): Promise<T> {
    calls.push(options as StructuredAgentGenerationWithFallbackOptions<unknown>);
    return result as T;
  }

  return { generateStructured, calls };
}

async function generateTitlePrompt(daemonConfig: {
  metadataGeneration?: Record<string, unknown>;
}): Promise<string> {
  const structured = createStructuredGenerator({
    title: "修复登录流程",
    branch: "fix-login-flow",
  });

  await generateBranchNameFromFirstAgentContext({
    agentManager: {} as AgentManager,
    cwd: "/tmp/repo",
    firstAgentContext: { prompt: "Fix the login flow" },
    logger: createLogger(),
    daemonConfig: daemonConfig as never,
    deps: { generateStructuredAgentResponseWithFallback: structured.generateStructured },
  });

  const firstCall = structured.calls[0];
  if (!firstCall) {
    throw new Error("expected structured generation call");
  }
  return firstCall.prompt;
}

describe("generateBranchNameFromFirstAgentContext host wording", () => {
  test("host title instructions replace the built-in title style", async () => {
    const prompt = await generateTitlePrompt({
      metadataGeneration: { title: { instructions: "用简体中文生成标题。" } },
    });

    expect(prompt).toContain("Title style:\n用简体中文生成标题。");
    expect(prompt).not.toContain("An actionable task label:");
  });

  test("wording is resolved per artifact — branch style keeps its default", async () => {
    const prompt = await generateTitlePrompt({
      metadataGeneration: { title: { instructions: "用简体中文生成标题。" } },
    });

    expect(prompt).toContain(
      "Branch style:\nA short task-shaped slug preserving the operation, target, and explicit identifier when present.",
    );
  });

  test("without host wording both styles keep their defaults", async () => {
    const prompt = await generateTitlePrompt({});

    expect(prompt).toContain("Title style:\nAn actionable task label:");
    expect(prompt).toContain("Branch style:\nA short task-shaped slug");
  });
});
