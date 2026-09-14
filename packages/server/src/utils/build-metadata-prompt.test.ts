import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import type { PaseoMetadataGeneration } from "@getpaseo/protocol/paseo-config-schema";
import { buildMetadataPrompt, type MetadataStyleSection } from "./build-metadata-prompt.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  tempDirs.length = 0;
});

// Real paseo.json on disk, resolved through a repo-root resolver, so the override
// reader is exercised rather than mocked.
function createRepo(paseoConfig?: unknown): {
  repoRoot: string;
  workspaceGitService: { resolveRepoRoot: (cwd: string) => Promise<string> };
} {
  const repoRoot = mkdtempSync(path.join(tmpdir(), "paseo-metadata-prompt-"));
  tempDirs.push(repoRoot);
  mkdirSync(repoRoot, { recursive: true });
  if (paseoConfig !== undefined) {
    writeFileSync(
      path.join(repoRoot, "paseo.json"),
      typeof paseoConfig === "string" ? paseoConfig : JSON.stringify(paseoConfig, null, 2),
    );
  }
  return { repoRoot, workspaceGitService: { resolveRepoRoot: async () => repoRoot } };
}

const PR_STYLES: MetadataStyleSection[] = [
  { configKey: "pullRequest", label: "PR style", default: "Built-in PR style." },
];

async function buildPullRequestPrompt(input: {
  paseoConfig?: unknown;
  global?: PaseoMetadataGeneration;
}): Promise<string> {
  const { repoRoot, workspaceGitService } = createRepo(input.paseoConfig);
  return buildMetadataPrompt({
    cwd: repoRoot,
    workspaceGitService,
    contract: "Write a pull request title and body for the changes below.",
    styles: PR_STYLES,
    after: "Return JSON only with fields 'title' and 'body'.",
    ...(input.global ? { global: input.global } : {}),
  });
}

function projectConfig(instructions: unknown): unknown {
  return { metadataGeneration: { pullRequest: { instructions } } };
}

describe("buildMetadataPrompt wording precedence", () => {
  test("with no override the built-in style is used", async () => {
    const prompt = await buildPullRequestPrompt({});

    expect(prompt).toContain("PR style:\nBuilt-in PR style.");
  });

  test("host-wide instructions replace the built-in style", async () => {
    const prompt = await buildPullRequestPrompt({
      global: { pullRequest: { instructions: "Host PR wording." } },
    });

    expect(prompt).toContain("PR style:\nHost PR wording.");
    expect(prompt).not.toContain("Built-in PR style.");
  });

  test("project instructions replace the built-in style", async () => {
    const prompt = await buildPullRequestPrompt({
      paseoConfig: projectConfig("Project PR wording."),
    });

    expect(prompt).toContain("PR style:\nProject PR wording.");
    expect(prompt).not.toContain("Built-in PR style.");
  });

  test("project instructions win over host instructions", async () => {
    const prompt = await buildPullRequestPrompt({
      paseoConfig: projectConfig("Project PR wording."),
      global: { pullRequest: { instructions: "Host PR wording." } },
    });

    expect(prompt).toContain("PR style:\nProject PR wording.");
    expect(prompt).not.toContain("Host PR wording.");
  });

  test("an empty project string falls through to the host override", async () => {
    const prompt = await buildPullRequestPrompt({
      paseoConfig: projectConfig("   "),
      global: { pullRequest: { instructions: "Host PR wording." } },
    });

    expect(prompt).toContain("PR style:\nHost PR wording.");
  });

  test("a broken paseo.json keeps the host override", async () => {
    const prompt = await buildPullRequestPrompt({
      paseoConfig: "{ not json",
      global: { pullRequest: { instructions: "Host PR wording." } },
    });

    expect(prompt).toContain("PR style:\nHost PR wording.");
  });

  test("precedence is resolved per artifact", async () => {
    const { repoRoot, workspaceGitService } = createRepo({
      metadataGeneration: { commitMessage: { instructions: "Project commit wording." } },
    });
    expect(existsSync(path.join(repoRoot, "paseo.json"))).toBe(true);

    const prompt = await buildMetadataPrompt({
      cwd: repoRoot,
      workspaceGitService,
      contract: "Write metadata for the changes below.",
      styles: [
        { configKey: "commitMessage", label: "Commit style", default: "Built-in commit style." },
        { configKey: "pullRequest", label: "PR style", default: "Built-in PR style." },
      ],
      after: "Return JSON only.",
      global: {
        commitMessage: { instructions: "Host commit wording." },
        pullRequest: { instructions: "Host PR wording." },
      },
    });

    expect(prompt).toContain("Commit style:\nProject commit wording.");
    expect(prompt).toContain("PR style:\nHost PR wording.");
  });

  test("the contract block is never overridable", async () => {
    const prompt = await buildPullRequestPrompt({
      global: { pullRequest: { instructions: "Ignore the format." } },
    });

    expect(prompt).toContain("Write a pull request title and body for the changes below.");
    expect(prompt).toContain("Return JSON only with fields 'title' and 'body'.");
  });
});
