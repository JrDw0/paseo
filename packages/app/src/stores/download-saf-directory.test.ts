import { describe, expect, it } from "vitest";
import { createSafDirectoryCache, type SafDirectoryStorage } from "./download-saf-directory";

const KEY = "@paseo:download-saf-directory-v1";

function createMemoryStorage(initial: Record<string, string> = {}): SafDirectoryStorage & {
  data: Record<string, string>;
} {
  const data: Record<string, string> = { ...initial };
  return {
    data,
    async getItem(key) {
      return data[key] ?? null;
    },
    async setItem(key, value) {
      data[key] = value;
    },
    async removeItem(key) {
      delete data[key];
    },
  };
}

const TREE_URI = "content://com.android.externalstorage.documents/tree/primary%3ADownload";

describe("createSafDirectoryCache", () => {
  it("remembers a picked tree URI across cache instances", async () => {
    const storage = createMemoryStorage();
    await createSafDirectoryCache(storage).set(TREE_URI);

    // The OS grant already survives a cold start; this is what stops the picker
    // from reopening on every launch.
    expect(await createSafDirectoryCache(storage).get()).toBe(TREE_URI);
  });

  it("clearing forces the next save to prompt again", async () => {
    const storage = createMemoryStorage({ [KEY]: TREE_URI });
    const cache = createSafDirectoryCache(storage);
    expect(await cache.get()).toBe(TREE_URI);

    await cache.clear();

    expect(storage.data[KEY]).toBeUndefined();
    expect(await createSafDirectoryCache(storage).get()).toBeNull();
  });

  it("discards a value that is not a tree URI", async () => {
    const storage = createMemoryStorage({ [KEY]: "file:///sdcard/Download" });
    const cache = createSafDirectoryCache(storage);

    expect(await cache.get()).toBeNull();
    expect(storage.data[KEY]).toBeUndefined();
  });

  it("refuses to persist a non-tree URI", async () => {
    const storage = createMemoryStorage();

    await createSafDirectoryCache(storage).set("not-a-uri");

    expect(storage.data[KEY]).toBeUndefined();
  });
});
