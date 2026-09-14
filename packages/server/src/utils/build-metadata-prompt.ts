import { readPaseoConfigJson } from "./paseo-config-file.js";
import {
  PaseoConfigSchema,
  type PaseoMetadataGeneration,
} from "@getpaseo/protocol/paseo-config-schema";

export type MetadataConfigKey = "title" | "branchName" | "commitMessage" | "pullRequest";

export interface RepoRootResolver {
  resolveRepoRoot: (cwd: string) => Promise<string>;
}

// A style section carries the default guidance for one artifact. It is replaced
// wholesale — never appended alongside — by `metadataGeneration.<configKey>.instructions`
// in the repo's paseo.json or in the host's ~/.paseo/config.json (see
// resolveInstructions), so custom wording never competes with the default. The
// contract block (what to produce, the JSON shape, and any correctness/safety
// rules) lives outside the sections and is never overridable.
export interface MetadataStyleSection {
  configKey: MetadataConfigKey;
  default: string;
  label?: string;
}

export interface BuildMetadataPromptOptions {
  cwd: string;
  contract: string;
  styles: MetadataStyleSection[];
  after: string;
  trailing?: string;
  workspaceGitService?: RepoRootResolver;
  // Host-wide wording from `agents.metadataGeneration` in ~/.paseo/config.json.
  global?: PaseoMetadataGeneration;
}

export async function buildMetadataPrompt(options: BuildMetadataPromptOptions): Promise<string> {
  const overrides = await readProjectMetadataOverrides(options);
  const styleBlocks = options.styles.map((section) =>
    renderStyleSection(section, resolveInstructions(section, overrides, options.global)),
  );
  const head = [options.contract, ...styleBlocks, options.after].join("\n\n");
  return options.trailing ? `${head}\n\n${options.trailing}` : head;
}

// Precedence is per artifact: project paseo.json, then the host config, then the
// built-in default. An empty project string falls through to the host override
// instead of shadowing it with nothing.
function resolveInstructions(
  section: MetadataStyleSection,
  project: PaseoMetadataGeneration | undefined,
  global: PaseoMetadataGeneration | undefined,
): string | undefined {
  return [project, global]
    .map((scope) => scope?.[section.configKey]?.instructions)
    .find(isNonEmptyString);
}

function renderStyleSection(section: MetadataStyleSection, override: string | undefined): string {
  const body = isNonEmptyString(override) ? override.trim() : section.default;
  return section.label ? `${section.label}:\n${body}` : body;
}

async function readProjectMetadataOverrides(
  options: Pick<BuildMetadataPromptOptions, "cwd" | "workspaceGitService">,
): Promise<PaseoMetadataGeneration | undefined> {
  if (!options.workspaceGitService) {
    return undefined;
  }
  try {
    const repoRoot = await options.workspaceGitService.resolveRepoRoot(options.cwd);
    const json = readPaseoConfigJson(repoRoot);
    return PaseoConfigSchema.parse(json).metadataGeneration;
  } catch {
    return undefined;
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}
