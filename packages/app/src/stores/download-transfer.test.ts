import { describe, expect, it, vi } from "vitest";
import {
  assertCompleteTransfer,
  BUFFERED_DOWNLOAD_MAX_BYTES,
  chooseDownloadTransport,
  computeDownloadProgress,
  createStallWatchdog,
  DOWNLOAD_STALL_TIMEOUT_MS,
  DownloadStalledError,
  IncompleteDownloadError,
} from "./download-transfer";

describe("chooseDownloadTransport", () => {
  const relayOnlyNative = {
    isNative: true,
    hasDirectTarget: false,
    hasClient: true,
    hasWorkspaceRoot: true,
  };

  it("streams on native even when the host advertises a direct address", () => {
    // The bug this pins: a stale LAN entry used to select the HTTP endpoint and
    // fail with "host unavailable" while the session was healthy.
    expect(chooseDownloadTransport({ ...relayOnlyNative, hasDirectTarget: true })).toEqual({
      transport: "sessionStream",
      errorKey: null,
    });
  });

  it("streams on native over a relay-only connection", () => {
    expect(chooseDownloadTransport(relayOnlyNative)).toEqual({
      transport: "sessionStream",
      errorKey: null,
    });
  });

  it("uses the HTTP endpoint on web when there is a direct address", () => {
    expect(
      chooseDownloadTransport({
        isNative: false,
        hasDirectTarget: true,
        hasClient: false,
        hasWorkspaceRoot: false,
      }),
    ).toEqual({ transport: "httpEndpoint", errorKey: null });
  });

  it("buffers over the session on web with no direct address", () => {
    expect(
      chooseDownloadTransport({
        isNative: false,
        hasDirectTarget: false,
        hasClient: true,
        hasWorkspaceRoot: true,
      }),
    ).toEqual({ transport: "sessionStream", errorKey: null });
  });

  it("names the missing prerequisite instead of blaming the host", () => {
    expect(chooseDownloadTransport({ ...relayOnlyNative, hasClient: false }).errorKey).toBe(
      "downloads.notConnected",
    );
    expect(chooseDownloadTransport({ ...relayOnlyNative, hasWorkspaceRoot: false }).errorKey).toBe(
      "downloads.missingWorkspace",
    );
  });
});

describe("BUFFERED_DOWNLOAD_MAX_BYTES", () => {
  it("refuses a file the tab cannot hold twice", () => {
    expect(BUFFERED_DOWNLOAD_MAX_BYTES).toBeLessThanOrEqual(256 * 1024 * 1024);
  });
});

describe("computeDownloadProgress", () => {
  it("returns null when the total size is unknown", () => {
    expect(computeDownloadProgress(Date.now(), 10, 0)).toBeNull();
  });

  it("clamps percent to the track when the file grew past its announced size", () => {
    const started = Date.now() - 1000;
    const progress = computeDownloadProgress(started, 200, 100);
    expect(progress?.percent).toBe(1);
  });

  it("clamps percent at zero for negative drift", () => {
    const started = Date.now() - 1000;
    const progress = computeDownloadProgress(started, -5, 100);
    expect(progress?.percent).toBe(0);
  });

  it("derives speed and remaining time from elapsed wall clock", () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const started = Date.now();
    vi.setSystemTime(2000);
    const progress = computeDownloadProgress(started, 1024 * 1024, 2 * 1024 * 1024);
    expect(progress).toEqual({
      percent: 0.5,
      bytesWritten: 1024 * 1024,
      totalBytes: 2 * 1024 * 1024,
      speed: 512 * 1024,
      eta: 2,
    });
    vi.useRealTimers();
  });
});

describe("assertCompleteTransfer", () => {
  it("accepts a transfer that delivered every promised byte", () => {
    expect(() => assertCompleteTransfer(4096, 4096)).not.toThrow();
  });

  it("rejects a truncated transfer, naming both counts", () => {
    expect(() => assertCompleteTransfer(4090, 4096)).toThrow(IncompleteDownloadError);
    expect(() => assertCompleteTransfer(4090, 4096)).toThrow(/4090 of 4096/);
  });

  it("rejects a transfer that delivered more than promised", () => {
    expect(() => assertCompleteTransfer(4097, 4096)).toThrow(IncompleteDownloadError);
  });
});

describe("createStallWatchdog", () => {
  it("fires once when chunks stop arriving", () => {
    vi.useFakeTimers();
    const onStall = vi.fn();
    const watchdog = createStallWatchdog(onStall);
    watchdog.kick();
    vi.advanceTimersByTime(DOWNLOAD_STALL_TIMEOUT_MS + 1);
    expect(onStall).toHaveBeenCalledTimes(1);
    watchdog.clear();
    vi.useRealTimers();
  });

  it("restarts the countdown on every chunk", () => {
    vi.useFakeTimers();
    const onStall = vi.fn();
    const watchdog = createStallWatchdog(onStall);
    watchdog.kick();
    for (let chunk = 0; chunk < 10; chunk += 1) {
      vi.advanceTimersByTime(DOWNLOAD_STALL_TIMEOUT_MS - 1000);
      watchdog.kick();
    }
    expect(onStall).not.toHaveBeenCalled();
    vi.advanceTimersByTime(DOWNLOAD_STALL_TIMEOUT_MS + 1);
    expect(onStall).toHaveBeenCalledTimes(1);
    watchdog.clear();
    vi.useRealTimers();
  });

  it("stops counting once cleared", () => {
    vi.useFakeTimers();
    const onStall = vi.fn();
    const watchdog = createStallWatchdog(onStall);
    watchdog.kick();
    watchdog.clear();
    vi.advanceTimersByTime(DOWNLOAD_STALL_TIMEOUT_MS * 2);
    expect(onStall).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("reports a stall as its own error class, never as a cancel", () => {
    expect(new DownloadStalledError().name).toBe("DownloadStalledError");
  });
});
