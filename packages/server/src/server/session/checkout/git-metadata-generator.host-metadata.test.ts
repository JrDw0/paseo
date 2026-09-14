import { describe, expect, it } from "vitest";

import type { CheckoutDiffResult } from "../../../utils/checkout-git.js";
import type { WorkspaceGitService } from "../../workspace-git-service.js";
import type { StructuredGenerationDaemonConfig } from "../../agent/structured-generation-providers.js";
import {
  createGitMetadataGenerator,
  type StructuredTextGeneration,
  type StructuredTextGenerationRequest,
} from "./git-metadata-generator.js";

type DiffSource = Pick<WorkspaceGitService, "getCheckoutDiff" | "resolveRepoRoot">;

const DIFF: CheckoutDiffResult = {
  diff: "diff --git a/src/foo.ts b/src/foo.ts\n+added\n",
  structured: [
    {
      path: "src/foo.ts",
      isNew: false,
      isDeleted: false,
      additions: 3,
      deletions: 1,
      hunks: [],
      status: "ok",
    },
  ],
};

function createDiffSource(): DiffSource {
  return {
    getCheckoutDiff: async () => DIFF,
    // No repo root on disk, so paseo.json never applies and only host wording can
    // change the style section.
    resolveRepoRoot: async () => "/tmp/git-metadata-generator-host-wording-missing-root",
  };
}

function createGeneration() {
  const prompts: string[] = [];
  const generation: StructuredTextGeneration = {
    generate: async <T>(request: StructuredTextGenerationRequest<T>): Promise<T> => {
      prompts.push(request.prompt);
      if (request.schemaName === "CommitMessage") {
        return { message: "fix: stop flaking" } as T;
      }
      return { title: "Stop flaking", body: "Retries the probe." } as T;
    },
  };
  return { generation, prompts };
}

function createDaemonConfig(metadataGeneration: unknown): () => StructuredGenerationDaemonConfig {
  return () => ({ metadataGeneration }) as StructuredGenerationDaemonConfig;
}

describe("createGitMetadataGenerator host wording", () => {
  it("commit prompt uses host commitMessage instructions", async () => {
    const { generation, prompts } = createGeneration();
    const generator = createGitMetadataGenerator({
      workspaceGitService: createDiffSource(),
      generation,
      readDaemonConfig: createDaemonConfig({
        commitMessage: { instructions: "遵循 Conventional Commits。" },
      }),
    });

    await generator.generateCommitMessage("/repo");

    expect(prompts[0]).toContain("遵循 Conventional Commits。");
    expect(prompts[0]).not.toContain("Concise, imperative mood, no trailing period.");
  });

  it("pull request prompt uses host pullRequest instructions", async () => {
    const { generation, prompts } = createGeneration();
    const generator = createGitMetadataGenerator({
      workspaceGitService: createDiffSource(),
      generation,
      readDaemonConfig: createDaemonConfig({
        pullRequest: { instructions: "正文包含 Testing 段落。" },
      }),
    });

    await generator.generatePullRequestText("/repo", "main");

    expect(prompts[0]).toContain("正文包含 Testing 段落。");
    expect(prompts[0]).not.toContain(
      "Clear, descriptive title; body explaining what changed and why.",
    );
  });

  it("without a daemon config reader the built-in styles are used", async () => {
    const { generation, prompts } = createGeneration();
    const generator = createGitMetadataGenerator({
      workspaceGitService: createDiffSource(),
      generation,
    });

    await generator.generateCommitMessage("/repo");

    expect(prompts[0]).toContain("Concise, imperative mood, no trailing period.");
  });
});
