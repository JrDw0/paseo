import {
  filterAndRankModelRows,
  getAllProviderModelRows,
  type ProviderSelectionModelRow,
  type ProviderSelectorProvider,
} from "@/provider-selection/provider-selection";

export type ModelBrowserView =
  | { kind: "all" }
  | { kind: "provider"; providerId: string; providerLabel: string };

export function resolveModelBrowserScrolling({
  isNative,
  isCompact,
}: {
  isNative: boolean;
  isCompact: boolean;
}): "sheet" | "independent" {
  return isNative && isCompact ? "sheet" : "independent";
}

/** A profile's model reference; used to match profiles back to model rows. */
export interface ModelProfileRef {
  provider: string;
  modelId: string;
}

/**
 * Groups profiles by `provider:modelId`, skipping profiles that name no model.
 * Pure so the model browser can test it apart from the component tree.
 */
export function groupProfilesByProviderModel<T extends ModelProfileRef>(
  refs: readonly T[],
): Map<string, T[]> {
  const lookup = new Map<string, T[]>();
  for (const ref of refs) {
    const modelId = ref.modelId.trim();
    if (!modelId) {
      continue;
    }
    const key = `${ref.provider}:${modelId}`;
    const existing = lookup.get(key);
    if (existing) {
      existing.push(ref);
    } else {
      lookup.set(key, [ref]);
    }
  }
  return lookup;
}

/** Search text as the model browser compares it. One definition, list and shortcuts alike. */
export function normalizeModelSearchQuery(value: string): string {
  return value.trim().toLowerCase();
}

export const DESKTOP_MODEL_ROW_HEIGHT = 40;
const DESKTOP_LIST_MIN_HEIGHT = 220;
const DESKTOP_LIST_BASE_HEIGHT = 80;
const DESKTOP_LIST_MAX_HEIGHT = 400;

/**
 * Height of the desktop model list.
 *
 * The mouse-opened list is capped so a long catalog never runs off screen. A
 * shortcut-opened list instead sizes to `minRows` rows, because every row a digit
 * can address has to be visible; that list is deliberately allowed past the cap.
 */
export function resolveModelListViewHeight(modelCount: number, minRows = 0): number {
  if (minRows > 0) {
    const rows = Math.min(Math.max(modelCount, 1), minRows);
    return Math.max(
      DESKTOP_LIST_MIN_HEIGHT,
      DESKTOP_LIST_BASE_HEIGHT + rows * DESKTOP_MODEL_ROW_HEIGHT,
    );
  }
  return Math.min(
    Math.max(
      DESKTOP_LIST_MIN_HEIGHT,
      DESKTOP_LIST_BASE_HEIGHT + modelCount * DESKTOP_MODEL_ROW_HEIGHT,
    ),
    DESKTOP_LIST_MAX_HEIGHT,
  );
}

/** What the root view shows: the provider drill-down, or ranked cross-provider results. */
export type ModelBrowserAllView =
  | { kind: "browse" }
  | { kind: "searchResults"; rows: ProviderSelectionModelRow[] }
  | { kind: "noSearchMatches" };

export function resolveModelBrowserAllView({
  providers,
  normalizedQuery,
  showAllRows,
}: {
  providers: ProviderSelectorProvider[];
  normalizedQuery: string;
  /**
   * List every model even with an empty query. A shortcut-opened panel sets this
   * for as long as it stays open. It cannot ride on search focus: the first
   * click on a row blurs the search input, and swapping the rows out for the
   * provider directory at that moment eats the click.
   */
  showAllRows: boolean;
}): ModelBrowserAllView {
  if (!normalizedQuery && !showAllRows) {
    return { kind: "browse" };
  }
  const allRows = getAllProviderModelRows(providers);
  const rows = normalizedQuery ? filterAndRankModelRows(allRows, normalizedQuery) : allRows;
  if (rows.length === 0) {
    return { kind: "noSearchMatches" };
  }
  return { kind: "searchResults", rows };
}

/** Where the picker lands when it opens. A sole provider skips the redundant root view. */
export function resolveInitialModelBrowserView({
  providers,
  selectedProvider,
  selectedModel,
  hasProfiles,
}: {
  providers: ProviderSelectorProvider[];
  selectedProvider: string;
  selectedModel: string;
  hasProfiles: boolean;
}): ModelBrowserView {
  const singleProvider = providers.length === 1 ? providers[0] : undefined;
  if (singleProvider) {
    return {
      kind: "provider",
      providerId: singleProvider.id,
      providerLabel: singleProvider.label,
    };
  }

  if (hasProfiles) {
    return { kind: "all" };
  }

  if (selectedProvider.length > 0 && selectedModel.length > 0) {
    const provider = providers.find((entry) => entry.id === selectedProvider);
    if (provider) {
      return { kind: "provider", providerId: provider.id, providerLabel: provider.label };
    }
  }

  return { kind: "all" };
}
