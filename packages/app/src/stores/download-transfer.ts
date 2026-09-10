/**
 * Transport-agnostic pieces of a device-side file download: progress math, byte
 * accounting, and the stall watchdog. Kept free of React Native and expo imports
 * so all of it is unit-testable in a plain Node environment.
 */

export interface DownloadProgress {
  percent: number;
  bytesWritten: number;
  totalBytes: number;
  speed: number;
  eta: number;
}

/**
 * A transfer that finished without every promised byte. The daemon announces the
 * size in `FileBegin` before it sends a single chunk, so a mismatch means the
 * stream was truncated (or the file changed underneath it) — the bytes on disk
 * are not the file the user tapped.
 */
export class IncompleteDownloadError extends Error {
  constructor(
    readonly receivedBytes: number,
    readonly expectedBytes: number,
  ) {
    super(`Incomplete download: received ${receivedBytes} of ${expectedBytes} bytes`);
    this.name = "IncompleteDownloadError";
  }
}

export function assertCompleteTransfer(receivedBytes: number, expectedBytes: number): void {
  if (receivedBytes !== expectedBytes) {
    throw new IncompleteDownloadError(receivedBytes, expectedBytes);
  }
}

/**
 * Returns null when the total size is unknown — a progress bar with no denominator
 * is worse than no progress bar.
 */
export function computeDownloadProgress(
  downloadStartTime: number,
  totalBytesWritten: number,
  totalBytesExpectedToWrite: number,
): DownloadProgress | null {
  if (totalBytesExpectedToWrite <= 0) {
    return null;
  }

  const now = Date.now();
  // A file that grows mid-transfer can report more bytes than it promised, and a
  // bar wider than its track reads as a broken download.
  const percent = Math.min(Math.max(totalBytesWritten / totalBytesExpectedToWrite, 0), 1);
  const elapsed = (now - downloadStartTime) / 1000;
  const speed = elapsed > 0 ? totalBytesWritten / elapsed : 0;
  const remaining = Math.max(totalBytesExpectedToWrite - totalBytesWritten, 0);
  const eta = speed > 0 ? remaining / speed : 0;

  return {
    percent,
    bytesWritten: totalBytesWritten,
    totalBytes: totalBytesExpectedToWrite,
    speed,
    eta,
  };
}

/**
 * A dead socket is caught by the client's liveness ping; a daemon that stays
 * connected but stops feeding chunks is not. Without this the download sits at
 * its last percentage until the transfer RPC times out half an hour later.
 *
 * At the daemon's 256 KiB framing this deadline is ~8 KB/s, far under anything
 * usable. It counts chunk gaps only — arm it at `FileBegin`, never at request
 * time: the daemon reads and UTF-8-validates the whole file to classify it
 * before it emits the first frame, which is legitimately slow on large files.
 */
export const DOWNLOAD_STALL_TIMEOUT_MS = 30_000;

/**
 * Raised when the watchdog ended the transfer. Kept distinct from a user cancel
 * and from a sink write failure, because all three surface as a rejected
 * `streamFile` and the toast must not claim the wrong one.
 */
export class DownloadStalledError extends Error {
  constructor() {
    super("Download stalled");
    this.name = "DownloadStalledError";
  }
}

export interface StallWatchdog {
  /** Call on every chunk; restarting the countdown. */
  kick(): void;
  clear(): void;
}

export function createStallWatchdog(
  onStall: () => void,
  timeoutMs: number = DOWNLOAD_STALL_TIMEOUT_MS,
): StallWatchdog {
  let handle: ReturnType<typeof setTimeout> | null = null;
  const clear = () => {
    if (handle) {
      clearTimeout(handle);
      handle = null;
    }
  };
  return {
    kick() {
      clear();
      handle = setTimeout(() => {
        handle = null;
        onStall();
      }, timeoutMs);
    },
    clear,
  };
}

/**
 * Which transport carries a download.
 *
 * Native never uses the HTTP endpoint: it needs an address the device can reach,
 * and on a phone the daemon is usually reachable only through the relay, which
 * carries WebSocket traffic and not HTTP. Choosing it by the mere presence of a
 * `directTcp` entry stranded downloads with "host unavailable" on a healthy
 * session whenever that address went stale. Web prefers the endpoint when a
 * direct address exists, because the browser then owns delivery instead of the
 * tab's heap.
 */
export type DownloadTransport = "sessionStream" | "httpEndpoint";

export interface DownloadTransportChoice {
  transport: DownloadTransport;
  /** i18n key to fail with when no transport can carry the download. */
  errorKey: string | null;
}

export function chooseDownloadTransport(input: {
  isNative: boolean;
  hasDirectTarget: boolean;
  hasClient: boolean;
  hasWorkspaceRoot: boolean;
}): DownloadTransportChoice {
  // The endpoint path does not use the session client, so a direct address wins
  // even when the WebSocket is down.
  if (!input.isNative && input.hasDirectTarget) {
    return { transport: "httpEndpoint", errorKey: null };
  }
  if (!input.hasClient) {
    return { transport: "sessionStream", errorKey: "downloads.notConnected" };
  }
  if (!input.hasWorkspaceRoot) {
    return { transport: "sessionStream", errorKey: "downloads.missingWorkspace" };
  }
  return { transport: "sessionStream", errorKey: null };
}

/**
 * Upper bound for the web buffered path. The whole file is held twice there (the
 * chunk copies plus the Blob built from them), so a several-hundred-MB download
 * takes a tab down with it. The direct-address path has no such limit because the
 * browser streams it.
 */
export const BUFFERED_DOWNLOAD_MAX_BYTES = 256 * 1024 * 1024;
