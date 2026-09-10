import AsyncStorage from "@react-native-async-storage/async-storage";
import { z } from "zod";
import { readValidatedString } from "@/storage/validated-storage";

/**
 * Where the user told us to save downloads (Android SAF tree URI).
 *
 * `expo-file-system/legacy` calls `takePersistableUriPermission` when the picker
 * returns, so the OS grant outlives the process — it is our own memory of the
 * URI that is lost, which is why every cold start used to re-open the picker.
 * The URI is kept so the grant can be reused; if the user revokes access to the
 * folder later, `clear()` drops it and the next save prompts again.
 */
const SAF_DIRECTORY_STORAGE_KEY = "@paseo:download-saf-directory-v1";

const SafTreeUriSchema = z.string().trim().startsWith("content://");

export interface SafDirectoryStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

export interface SafDirectoryCache {
  /** Persisted tree URI, or null when the user has never picked one. */
  get(): Promise<string | null>;
  set(directoryUri: string): Promise<void>;
  clear(): Promise<void>;
}

export function createSafDirectoryCache(
  storage: SafDirectoryStorage = AsyncStorage,
  storageKey: string = SAF_DIRECTORY_STORAGE_KEY,
): SafDirectoryCache {
  let cached: string | null | undefined;
  return {
    async get() {
      if (cached === undefined) {
        cached = await readValidatedString(storage, storageKey, SafTreeUriSchema);
      }
      return cached;
    },
    async set(directoryUri) {
      if (!SafTreeUriSchema.safeParse(directoryUri).success) {
        return;
      }
      cached = directoryUri;
      await storage.setItem(storageKey, directoryUri);
    },
    async clear() {
      cached = null;
      await storage.removeItem(storageKey);
    },
  };
}
