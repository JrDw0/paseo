import { create } from "zustand";
import { Platform } from "react-native";
import { File as FSFile, Paths } from "expo-file-system";
import * as LegacyFileSystem from "expo-file-system/legacy";
import * as Sharing from "expo-sharing";
import {
  FileStreamCancelledError,
  FileStreamIncompleteError,
  type DaemonClient,
} from "@getpaseo/client/internal/daemon-client";
import type { HostProfile } from "@/types/host-connection";
import { buildDaemonWebSocketUrl } from "@/utils/daemon-endpoints";
import { isNative, isWeb } from "@/constants/platform";
import { i18n } from "@/i18n/i18next";
import {
  copyLocalFileToSafDocument,
  openLocalFileInViewer,
} from "../../modules/paseo-downloads/src/index";
import {
  assertCompleteTransfer,
  BUFFERED_DOWNLOAD_MAX_BYTES,
  chooseDownloadTransport,
  computeDownloadProgress,
  createStallWatchdog,
  DownloadStalledError,
  IncompleteDownloadError,
  type DownloadProgress,
} from "./download-transfer";
import { createSafDirectoryCache } from "./download-saf-directory";

export type { DownloadProgress };

export interface Download {
  id: string;
  serverId: string;
  scopeId: string;
  fileName: string;
  status: "downloading" | "complete" | "error";
  message?: string;
  /** Where the bytes landed on disk (native only); null/undefined on web. */
  localUri?: string | null;
  mimeType?: string | null;
  /** Feedback for a post-download action (open/save-to-folder), shown in the toast. */
  actionMessage?: string | null;
  /**
   * Set once the payload has been handed to something we don't control: an
   * external viewer streaming it through a FileProvider URI, or the share sheet
   * presenting it. The cache copy is the only copy, so it must outlive the toast.
   */
  handedOffAt?: number | null;
  /** Set while a share sheet is open, so nothing auto-dismisses the row. */
  actionInFlight?: boolean;
  progress?: DownloadProgress;
  startedAt: number;
}

interface DownloadState {
  downloads: Map<string, Download>;
  activeDownloadId: string | null;

  startDownload: (params: {
    serverId: string;
    scopeId: string;
    fileName: string;
    path: string;
    /** Root to read from when the file lives outside the workspace. */
    cwd?: string;
    workspaceRoot: string;
    client: DaemonClient | null;
    daemonProfile: HostProfile | undefined;
    /** Connection the host runtime is using right now; `null` while disconnected. */
    activeConnectionId: string | null;
    requestFileDownloadToken: (path: string) => Promise<{
      token: string | null;
      fileName: string | null;
      mimeType: string | null;
      error: string | null;
    }>;
    /** Test seam for the web endpoint path; the app always uses `fetch`. */
    fetchFile?: typeof fetch;
  }) => Promise<void>;

  updateProgress: (id: string, progress: DownloadProgress) => void;
  completeDownload: (
    id: string,
    extras?: { localUri?: string | null; mimeType?: string | null },
  ) => void;
  failDownload: (id: string, message: string) => void;
  /** Stops an in-flight transfer. Settles through the normal error path. */
  cancelDownload: (id: string) => void;
  dismissDownload: (id: string) => void;
  /** Post-download actions, gated to Android downloads that have a local file. */
  openDownload: (id: string) => Promise<void>;
  saveDownload: (id: string) => Promise<void>;
  setDownloadActionMessage: (id: string, message: string | null) => void;
}

/**
 * Finished downloads stay in the toast queue until dismissed. Without a cap the
 * queue grows forever; entries are dropped, never their payloads — a viewer may
 * still be reading a file the user opened minutes ago.
 */
const MAX_RETAINED_COMPLETED = 5;

/** Progress is per 256 KiB frame; a toast does not need 4000 renders a gigabyte. */
const PROGRESS_REPORT_INTERVAL_MS = 100;

function generateDownloadId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

/** Live abort handles, kept out of store state so state stays serializable. */
const downloadControllers = new Map<string, AbortController>();

export const useDownloadStore = create<DownloadState>()((set, get) => ({
  downloads: new Map(),
  activeDownloadId: null,

  startDownload: async ({
    serverId,
    scopeId,
    fileName,
    path,
    cwd,
    workspaceRoot,
    client,
    daemonProfile,
    activeConnectionId,
    requestFileDownloadToken,
    fetchFile = fetch,
  }) => {
    const id = generateDownloadId();
    const download: Download = {
      id,
      serverId,
      scopeId,
      fileName,
      status: "downloading",
      startedAt: Date.now(),
    };

    set((state) => ({
      downloads: new Map(state.downloads).set(id, download),
      activeDownloadId: id,
    }));

    const controller = new AbortController();
    downloadControllers.set(id, controller);

    const root = cwd ?? workspaceRoot;

    try {
      const downloadTarget = resolveDaemonDownloadTarget(daemonProfile, activeConnectionId);
      const choice = chooseDownloadTransport({
        isNative,
        hasDirectTarget: downloadTarget !== null,
        hasClient: client !== null,
        hasWorkspaceRoot: root.length > 0,
      });
      if (choice.errorKey) {
        throw new Error(i18n.t(choice.errorKey));
      }

      if (choice.transport === "httpEndpoint" && downloadTarget) {
        await downloadViaHttpEndpoint({
          id,
          fileName,
          path,
          downloadTarget,
          signal: controller.signal,
          requestFileDownloadToken,
          fetchFile,
        });
        return;
      }

      await downloadViaSessionStream({ id, fileName, path, client: client!, workspaceRoot: root });
    } catch (error) {
      const message = describeDownloadError(error);
      console.warn("[DownloadStore] Download failed:", error, message);
      get().failDownload(id, message);
    } finally {
      downloadControllers.delete(id);
    }
  },

  updateProgress: (id, progress) => {
    set((state) => {
      const download = state.downloads.get(id);
      if (!download || download.status !== "downloading") {
        return state;
      }
      const updated = new Map(state.downloads);
      updated.set(id, { ...download, progress });
      return { downloads: updated };
    });
  },

  completeDownload: (id, extras) => {
    set((state) => {
      const download = state.downloads.get(id);
      // Terminal states are terminal: an action that failed afterwards must not
      // rewrite a download the user already saw succeed.
      if (!download || download.status !== "downloading") {
        return state;
      }
      const updated = new Map(state.downloads).set(id, {
        ...download,
        status: "complete",
        localUri: extras?.localUri ?? null,
        mimeType: extras?.mimeType ?? download.mimeType ?? null,
      });
      return {
        downloads: evictRetainedDownloads(updated),
        activeDownloadId: id,
      };
    });
  },

  failDownload: (id, message) => {
    set((state) => {
      const download = state.downloads.get(id);
      if (!download || download.status === "complete") {
        return state;
      }
      const updated = new Map(state.downloads).set(id, {
        ...download,
        status: "error",
        message,
      });
      return {
        downloads: evictRetainedDownloads(updated),
        activeDownloadId: id,
      };
    });
  },

  cancelDownload: (id) => {
    downloadControllers.get(id)?.abort();
  },

  dismissDownload: (id) => {
    const dismissed = get().downloads.get(id);
    if (dismissed) {
      downloadControllers.get(id)?.abort();
      if (!dismissed.handedOffAt) {
        deleteLocalCacheCopy(dismissed);
      }
    }
    set((state) => {
      const updated = new Map(state.downloads);
      updated.delete(id);
      const newActiveId =
        state.activeDownloadId === id ? findMostRecentDownloadId(updated) : state.activeDownloadId;
      return { downloads: updated, activeDownloadId: newActiveId };
    });
  },

  openDownload: async (id) => {
    const download = get().downloads.get(id);
    if (!download?.localUri) {
      return;
    }
    // The viewer reads through the content URI for as long as it stays open, so
    // this row's cache copy stops being disposable right now.
    markHandedOff(id);
    try {
      await openLocalFileInViewer(download.localUri, download.mimeType ?? null);
      get().setDownloadActionMessage(id, null);
    } catch {
      get().setDownloadActionMessage(id, i18n.t("downloads.openFailed"));
    }
  },

  saveDownload: async (id) => {
    const download = get().downloads.get(id);
    if (!download?.localUri) {
      return;
    }
    markHandedOff(id);
    try {
      const saved = await saveToAndroidDirectory({
        uri: download.localUri,
        mimeType: download.mimeType ?? null,
        fileName: download.fileName,
      });
      get().setDownloadActionMessage(
        id,
        saved ? i18n.t("downloads.savedToDirectory") : i18n.t("downloads.saveCancelled"),
      );
    } catch {
      get().setDownloadActionMessage(id, i18n.t("downloads.saveFailed"));
    }
  },

  setDownloadActionMessage: (id, message) => {
    set((state) => {
      const download = state.downloads.get(id);
      if (!download) {
        return state;
      }
      const updated = new Map(state.downloads);
      updated.set(id, { ...download, actionMessage: message ?? null });
      return { downloads: updated };
    });
  },
}));

function markHandedOff(id: string): void {
  useDownloadStore.setState((state) => {
    const download = state.downloads.get(id);
    if (!download) {
      return state;
    }
    const updated = new Map(state.downloads);
    updated.set(id, { ...download, handedOffAt: Date.now() });
    return { downloads: updated };
  });
}

/** Error classes first: the message text is the daemon's, and it is not localized. */
function describeDownloadError(error: unknown): string {
  if (error instanceof FileStreamCancelledError) {
    return i18n.t("downloads.cancelled");
  }
  if (error instanceof DownloadStalledError) {
    return i18n.t("downloads.stalled");
  }
  if (error instanceof FileStreamIncompleteError || error instanceof IncompleteDownloadError) {
    return i18n.t("downloads.incomplete");
  }
  if (error instanceof BufferedDownloadTooLargeError) {
    return i18n.t("downloads.tooLarge");
  }
  const raw = error instanceof Error ? error.message : "";
  const key = DOWNLOAD_ERROR_KEYS.find((entry) => raw.includes(entry.match))?.key;
  if (key) {
    return i18n.t(key);
  }
  return raw || i18n.t("downloads.failed");
}

/** Daemon-authored failures, matched on the strings `file-explorer` throws. */
const DOWNLOAD_ERROR_KEYS: ReadonlyArray<{ match: string; key: string }> = [
  { match: "No such file or directory", key: "downloads.notFound" },
  { match: "Requested path is not a file", key: "downloads.notFound" },
  { match: "File not found", key: "downloads.notFound" },
  { match: "File changed during transfer", key: "downloads.changed" },
  { match: "File is too large", key: "downloads.tooLarge" },
  { match: "Update the host", key: "downloads.hostTooOld" },
];

/**
 * Keeps the newest `MAX_RETAINED_COMPLETED` finished rows. Payloads survive: an
 * external viewer may still be reading one, and the cache directory is the OS's
 * to reclaim.
 */
function evictRetainedDownloads(downloads: Map<string, Download>): Map<string, Download> {
  const finished = Array.from(downloads.values())
    .filter((download) => download.status !== "downloading")
    // Oldest first, and `startedAt` is when the download began — a slow transfer
    // that finishes last must not be the one thrown out for being oldest.
    .sort((a, b) => a.startedAt - b.startedAt);
  const excess = finished.length - MAX_RETAINED_COMPLETED;
  for (const evicted of finished.slice(0, Math.max(excess, 0))) {
    downloads.delete(evicted.id);
  }
  return downloads;
}

function findMostRecentDownloadId(downloads: Map<string, Download>): string | null {
  let mostRecent: Download | null = null;
  for (const download of downloads.values()) {
    if (!mostRecent || download.startedAt > mostRecent.startedAt) {
      mostRecent = download;
    }
  }
  return mostRecent?.id ?? null;
}

/** Thrown before any bytes move when the buffered web path is asked for too much. */
class BufferedDownloadTooLargeError extends Error {
  constructor(readonly sizeBytes: number) {
    super(`File is too large to download in the browser (${sizeBytes} bytes)`);
    this.name = "BufferedDownloadTooLargeError";
  }
}

interface SessionDownloadOutcome {
  /** Local file URI on native; null on web where the browser handles delivery. */
  uri: string | null;
  mimeType: string | null;
}

/**
 * Streams a workspace file over the session WebSocket via `DaemonClient.streamFile`.
 * Native appends each chunk to a cache file through a FileHandle; web buffers the
 * chunks into a Blob. This is the only transport on native, and on web it is the
 * fallback for hosts without a direct HTTP address.
 */
async function streamFileDownload(params: {
  client: DaemonClient;
  workspaceRoot: string;
  path: string;
  fileName: string;
  signal: AbortSignal;
  /** Called when the daemon goes quiet; the caller aborts the transfer. */
  onStall: () => void;
  onProgress: (totalBytesWritten: number, totalBytesExpectedToWrite: number) => void;
}): Promise<SessionDownloadOutcome> {
  const { client, workspaceRoot, path, fileName, signal, onStall, onProgress } = params;
  let totalBytes = 0;

  // Armed on the first frame, not here: the daemon classifies the file by
  // reading all of it before `FileBegin`, which is slow and legitimate.
  let stalled = false;
  const watchdog = createStallWatchdog(() => {
    stalled = true;
    onStall();
  });
  const stop = <T>(value: T): T => {
    watchdog.clear();
    return value;
  };

  try {
    if (isWeb) {
      const chunks: BlobPart[] = [];
      const result = await client.streamFile({
        cwd: workspaceRoot,
        path,
        signal,
        handlers: {
          onBegin: (metadata) => {
            if (metadata.size > BUFFERED_DOWNLOAD_MAX_BYTES) {
              throw new BufferedDownloadTooLargeError(metadata.size);
            }
            totalBytes = metadata.size;
            watchdog.kick();
          },
          onChunk: (chunk, receivedBytes) => {
            // The frame payload is a view into the decoded frame; the Blob keeps
            // it alive, so take an owned copy.
            chunks.push(chunk.slice());
            watchdog.kick();
            onProgress(receivedBytes, totalBytes);
          },
        },
      });
      assertCompleteTransfer(result.receivedBytes, result.size);
      saveBrowserBlob(new Blob(chunks, { type: result.mime }), fileName);
      return stop({ uri: null, mimeType: result.mime });
    }

    const targetFile = reserveDownloadTargetFile(fileName);
    // Boxed so control flow keeps the FileHandle across callback assignments.
    const streamState: { handle: ReturnType<FSFile["open"]> | null } = { handle: null };
    try {
      const result = await client.streamFile({
        cwd: workspaceRoot,
        path,
        signal,
        handlers: {
          onBegin: (metadata) => {
            streamState.handle = targetFile.open();
            totalBytes = metadata.size;
            watchdog.kick();
          },
          onChunk: (chunk, receivedBytes) => {
            watchdog.kick();
            streamState.handle?.writeBytes(chunk);
            onProgress(receivedBytes, totalBytes);
          },
        },
      });
      assertCompleteTransfer(result.receivedBytes, result.size);
      closeHandle(streamState.handle);
      return { uri: targetFile.uri, mimeType: result.mime };
    } catch (error) {
      // Close first: an unlink under an open handle is fine on Android but the
      // close can still throw, and that error would bury the real one.
      closeHandle(streamState.handle);
      try {
        if (targetFile.exists) {
          targetFile.delete();
        }
      } catch {
        // best-effort cleanup of the partial download
      }
      throw error;
    }
  } catch (error) {
    throw stalled ? new DownloadStalledError() : error;
  } finally {
    watchdog.clear();
  }
}

function closeHandle(handle: ReturnType<FSFile["open"]> | null): void {
  try {
    handle?.close();
  } catch {
    // already flushed or already gone; the caller's error is the interesting one
  }
}

async function downloadViaSessionStream(params: {
  id: string;
  client: DaemonClient;
  workspaceRoot: string;
  path: string;
  fileName: string;
}): Promise<void> {
  const { id, client, workspaceRoot, path, fileName } = params;
  const downloadStartTime = Date.now();
  let lastReport = 0;
  const signal = downloadControllers.get(id)?.signal;
  if (!signal) {
    throw new Error(i18n.t("downloads.failed"));
  }

  const outcome = await streamFileDownload({
    client,
    workspaceRoot,
    path,
    fileName,
    signal,
    onStall: () => downloadControllers.get(id)?.abort(),
    onProgress: (totalBytesWritten, totalBytesExpectedToWrite) => {
      const now = Date.now();
      if (now - lastReport < PROGRESS_REPORT_INTERVAL_MS) {
        return;
      }
      lastReport = now;
      const progress = computeDownloadProgress(
        downloadStartTime,
        totalBytesWritten,
        totalBytesExpectedToWrite,
      );
      if (progress) {
        useDownloadStore.getState().updateProgress(id, progress);
      }
    },
  });

  useDownloadStore.getState().completeDownload(id, {
    localUri: outcome.uri,
    mimeType: outcome.mimeType,
  });

  // On iOS the share sheet doubles as open-in/save-as and fires right away; on
  // Android the toast offers open/save actions against the cached file instead.
  if (outcome.uri && Platform.OS !== "android") {
    setActionInFlight(id, true);
    try {
      await shareDownloadedFile({ uri: outcome.uri, mimeType: outcome.mimeType, fileName });
      markHandedOff(id);
    } finally {
      setActionInFlight(id, false);
    }
  }
}

function setActionInFlight(id: string, inFlight: boolean): void {
  useDownloadStore.setState((state) => {
    const download = state.downloads.get(id);
    if (!download) {
      return state;
    }
    const updated = new Map(state.downloads);
    updated.set(id, { ...download, actionInFlight: inFlight });
    return { downloads: updated };
  });
}

async function shareDownloadedFile(params: {
  uri: string;
  mimeType: string | null;
  fileName: string;
}): Promise<void> {
  if (!(await Sharing.isAvailableAsync())) {
    return;
  }
  await Sharing.shareAsync(params.uri, {
    mimeType: params.mimeType ?? undefined,
    dialogTitle: params.fileName
      ? i18n.t("downloads.shareFileNamed", { fileName: params.fileName })
      : i18n.t("downloads.shareFile"),
  });
}

/**
 * Android's share sheet only lists forward targets (WeChat, QQ, …) with no
 * "save to device" — useless for downloads. Save into a user-picked directory
 * through SAF instead, starting the picker at Download.
 */
const ANDROID_SAF_INITIAL_URI =
  "content://com.android.externalstorage.documents/document/primary%3ADownload";
const safDirectories = createSafDirectoryCache();
/** One in-flight picker at a time: two saves must not stack two prompts. */
let androidSafDirectoryPromise: Promise<string | null> | null = null;

function promptAndroidSafDirectory(): Promise<string | null> {
  androidSafDirectoryPromise ??=
    LegacyFileSystem.StorageAccessFramework.requestDirectoryPermissionsAsync(
      ANDROID_SAF_INITIAL_URI,
    )
      .then(async (permission) => {
        if (!permission.granted) {
          return null;
        }
        await safDirectories.set(permission.directoryUri);
        return permission.directoryUri;
      })
      .finally(() => {
        androidSafDirectoryPromise = null;
      });
  return androidSafDirectoryPromise;
}

async function requestAndroidSafDirectory(): Promise<string | null> {
  const remembered = await safDirectories.get();
  if (remembered) {
    return remembered;
  }
  return promptAndroidSafDirectory();
}

/**
 * Returns false when the user cancels the directory picker — the file then stays
 * in app cache and no copy landed in shared storage.
 */
async function saveToAndroidDirectory(params: {
  uri: string;
  mimeType: string | null;
  fileName: string;
}): Promise<boolean> {
  const SAF = LegacyFileSystem.StorageAccessFramework;
  const directoryUri = await requestAndroidSafDirectory();
  if (!directoryUri) {
    return false; // user cancelled — the file stays in app cache
  }
  let targetUri: string;
  try {
    targetUri = await SAF.createFileAsync(
      directoryUri,
      params.fileName,
      params.mimeType ?? "application/octet-stream",
    );
  } catch (error) {
    // The remembered folder can be revoked in Settings or the provider can go
    // away; forget it so the next save prompts again instead of failing forever.
    await safDirectories.clear();
    throw error;
  }
  // expo-file-system has no append/streaming write for content:// URIs (base64
  // writeAsStringAsync OOMs on large files), so the copy runs natively.
  try {
    await copyLocalFileToSafDocument(params.uri, targetUri);
  } catch (error) {
    try {
      await SAF.deleteAsync(targetUri);
    } catch {
      // best-effort: drop the empty/truncated doc so it doesn't litter Download
    }
    throw error;
  }
  return true;
}

/** Best-effort cleanup once the toast is dismissed; the SAF copy stays. */
function deleteLocalCacheCopy(download: Download): void {
  if (!isNative || !download.localUri) {
    return;
  }
  try {
    new FSFile(download.localUri).delete();
  } catch {
    // cache files are disposable — the OS will sweep leftovers
  }
}

async function downloadViaHttpEndpoint(params: {
  id: string;
  fileName: string;
  path: string;
  /** Caller has already resolved a direct TCP target. */
  downloadTarget: DownloadTarget;
  signal: AbortSignal;
  fetchFile: typeof fetch;
  requestFileDownloadToken: (path: string) => Promise<{
    token: string | null;
    fileName: string | null;
    mimeType: string | null;
    error: string | null;
  }>;
}): Promise<void> {
  const { id, fileName, path, downloadTarget, signal, requestFileDownloadToken, fetchFile } =
    params;

  const tokenResponse = await requestFileDownloadToken(path);
  if (signal.aborted) {
    throw new FileStreamCancelledError();
  }
  if (tokenResponse.error || !tokenResponse.token) {
    throw new Error(tokenResponse.error ?? i18n.t("downloads.requestTokenFailed"));
  }

  const resolvedFileName = tokenResponse.fileName ?? fileName;
  const downloadUrl = buildDownloadUrl(downloadTarget.baseUrl, tokenResponse.token);

  // Only web reaches this transport (see `chooseDownloadTransport`), so fetch the
  // bytes instead of pointing the window at the URL. A link would navigate the
  // whole app away and let a proxy's 401 or 404 page replace it.
  const file = await fetchDownload(fetchFile, downloadUrl, downloadTarget.authHeader);
  saveBrowserBlob(file, resolvedFileName);
  useDownloadStore.getState().completeDownload(id, { mimeType: tokenResponse.mimeType });
}

/**
 * Reads the endpoint response into a Blob. Cookies go along because the host's WebSocket
 * handshake sends them too, so a proxy in front of the host lets the download through.
 * Redirects are refused: a proxy that redirects to a login page would be saved as the file.
 */
async function fetchDownload(
  fetchFile: typeof fetch,
  url: string,
  authHeader: string | null,
): Promise<Blob> {
  const headers = authHeader ? { Authorization: authHeader } : undefined;
  let response: Response;
  try {
    response = await fetchFile(url, { credentials: "include", redirect: "error", headers });
  } catch {
    throw new Error(i18n.t("downloads.failed"));
  }
  if (!response.ok) {
    throw new Error(i18n.t("downloads.httpFailed", { status: response.status }));
  }
  try {
    // The body streams after the headers, so the connection can still drop here.
    return await response.blob();
  } catch {
    throw new Error(i18n.t("downloads.failed"));
  }
}

interface DownloadTarget {
  baseUrl: string;
  /** `Basic …`, carried as a request header: a fetch URL cannot hold credentials. */
  authHeader: string | null;
}

/**
 * Returns null when the connection in use has no direct TCP address (relay, SSH,
 * socket, pipe, or none yet). Matching the active connection matters: a stale
 * `directTcp` entry in the profile would otherwise send the download to an
 * address this device cannot reach while the relay session is perfectly healthy.
 */
function resolveDaemonDownloadTarget(
  daemon: HostProfile | undefined,
  activeConnectionId: string | null,
): DownloadTarget | null {
  const connection = daemon?.connections.find((conn) => conn.id === activeConnectionId) ?? null;
  if (connection?.type !== "directTcp") {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(
      buildDaemonWebSocketUrl(connection.endpoint, { useTls: connection.useTls ?? false }),
    );
  } catch {
    return null;
  }

  if (parsed.protocol === "ws:") {
    parsed.protocol = "http:";
  } else if (parsed.protocol === "wss:") {
    parsed.protocol = "https:";
  }

  let authHeader: string | null = null;
  if (parsed.username || parsed.password) {
    const username = decodeURIComponent(parsed.username);
    const password = decodeURIComponent(parsed.password);
    authHeader = `Basic ${btoa(`${username}:${password}`)}`;
    parsed.username = "";
    parsed.password = "";
  }

  parsed.pathname = parsed.pathname.replace(/\/ws\/?$/, "/");

  return { baseUrl: parsed.origin, authHeader };
}

function buildDownloadUrl(baseUrl: string, token: string): string {
  const url = new URL("/api/files/download", baseUrl);
  url.searchParams.set("token", token);
  return url.toString();
}

/**
 * Hands a Blob to the browser's download flow. The URL is revoked late on purpose: the
 * browser may still be reading the blob while its save prompt sits open.
 */
function saveBrowserBlob(file: Blob, fileName: string) {
  if (typeof document === "undefined") {
    return;
  }

  const url = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.rel = "noopener";
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/**
 * Picks a free cache filename and claims it in the same step. Claiming matters:
 * the payload is not created until the daemon sends `FileBegin`, which is a
 * round trip plus a whole-file classification away, so two downloads of the same
 * name that only *probed* would both pick `film.mp4` — and the loser's cleanup
 * would delete the winner's in-flight file while the winner still reported
 * success against a path that no longer exists.
 */
function reserveDownloadTargetFile(fileName: string): FSFile {
  const directory = Paths.cache ?? Paths.document;
  if (!directory) {
    throw new Error("No download directory available.");
  }

  const safeName = sanitizeDownloadFileName(fileName);
  const split = splitFileName(safeName);
  for (let suffix = 0; suffix < 10_000; suffix += 1) {
    const name = suffix === 0 ? safeName : `${split.base} (${suffix})${split.ext}`;
    const candidate = new FSFile(directory, name);
    try {
      // `create()` throws when the path already exists, which makes probe-and-
      // claim a single step against a concurrent download.
      candidate.create();
      return candidate;
    } catch {
      // taken between the last listing and now, or unwritable name — try the next
    }
  }
  throw new Error(`Could not reserve a download filename for ${safeName}.`);
}

function sanitizeDownloadFileName(fileName: string): string {
  const trimmed = fileName.trim();
  if (!trimmed) {
    return "download";
  }
  return trimmed.replace(/[\\/:*?"<>|]+/g, "_");
}

function splitFileName(fileName: string): { base: string; ext: string } {
  const lastDot = fileName.lastIndexOf(".");
  if (lastDot <= 0) {
    return { base: fileName, ext: "" };
  }
  return {
    base: fileName.slice(0, lastDot),
    ext: fileName.slice(lastDot),
  };
}

export function formatSpeed(bytesPerSecond: number): string {
  if (bytesPerSecond < 1024) {
    return `${Math.round(bytesPerSecond)} B/s`;
  }
  if (bytesPerSecond < 1024 * 1024) {
    return `${(bytesPerSecond / 1024).toFixed(1)} KB/s`;
  }
  return `${(bytesPerSecond / (1024 * 1024)).toFixed(1)} MB/s`;
}

export function formatEta(seconds: number): string {
  if (seconds < 1) {
    return "< 1s";
  }
  if (seconds < 60) {
    return `${Math.round(seconds)}s`;
  }
  const mins = Math.floor(seconds / 60);
  const secs = Math.round(seconds % 60);
  return `${mins}m ${secs}s`;
}
