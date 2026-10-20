import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HostProfile } from "@/types/host-connection";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";

/**
 * Regression coverage for the transport decision that made every relay-only
 * download fail with "Download host is unavailable", and for the two ways the
 * first streamed implementation corrupted files: a name shared by concurrent
 * downloads, and a transfer that stopped short of the announced size.
 */

const fs = vi.hoisted(() => {
  interface Fake {
    bytes: Uint8Array[];
    closed: boolean;
    deleted: boolean;
  }
  const files = new Map<string, Fake>();
  const openHandles: Fake[] = [];

  class FakeHandle {
    constructor(private readonly file: Fake) {}
    writeBytes(chunk: Uint8Array) {
      if (this.file.deleted) throw new Error("write after delete");
      this.file.bytes.push(chunk);
    }
    close() {
      this.file.closed = true;
    }
  }

  class FakeFile {
    private readonly fake: Fake;
    constructor(
      _directory: unknown,
      public readonly name: string,
    ) {
      this.fake = { bytes: [], closed: false, deleted: false };
    }
    get uri() {
      return `file://cache/${this.name}`;
    }
    get exists() {
      return files.has(this.name);
    }
    create() {
      if (files.has(this.name)) {
        throw new Error(`${this.name} already exists`);
      }
      files.set(this.name, this.fake);
      openHandles.push(this.fake);
    }
    open() {
      return new FakeHandle(this.fake);
    }
    delete() {
      this.fake.deleted = true;
      files.delete(this.name);
    }
  }

  return {
    FakeFile,
    files,
    contentsOf(name: string) {
      const fake = files.get(name);
      if (!fake) return null;
      const total = fake.bytes.reduce((n, chunk) => n + chunk.byteLength, 0);
      const out = new Uint8Array(total);
      let offset = 0;
      for (const chunk of fake.bytes) {
        out.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return out;
    },
    names() {
      return [...files.keys()];
    },
  };
});

vi.mock("expo-file-system", () => ({
  File: fs.FakeFile,
  Paths: { cache: { uri: "file://cache/" }, document: null },
}));

vi.mock("expo-file-system/legacy", () => ({
  StorageAccessFramework: {
    requestDirectoryPermissionsAsync: vi.fn(async () => ({ granted: false })),
    createFileAsync: vi.fn(async () => "content://saf/file"),
    writeAsync: vi.fn(async () => {}),
  },
}));

vi.mock("expo-sharing", () => ({
  isAvailableAsync: vi.fn(async () => false),
  shareAsync: vi.fn(async () => {}),
}));

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: async () => null,
    setItem: async () => {},
    removeItem: async () => {},
  },
}));

vi.mock("@/constants/platform", () => ({ isNative: true, isWeb: false }));

vi.mock("@/i18n/i18next", () => ({
  i18n: { t: (key: string) => key },
}));

vi.mock("../../modules/paseo-downloads/src/index", () => ({
  copyLocalFileToSafDocument: vi.fn(async () => {}),
  openLocalFileInViewer: vi.fn(async () => {}),
}));

const RELAY_ONLY_PROFILE = {
  connections: [
    {
      id: "relay:relay.example",
      type: "relay",
      relayEndpoint: "relay.example",
      daemonPublicKeyB64: "AAAA",
    },
  ],
} as unknown as HostProfile;

/** Stands in for the daemon: announces `size`, then emits `chunks`. */
function streamingClient(options: { size: number; chunks: Uint8Array[]; receivedBytes?: number }) {
  return {
    streamFile: vi.fn(
      async (params: {
        handlers?: {
          onBegin?: (metadata: { size: number }) => void;
          onChunk?: (chunk: Uint8Array, receivedBytes: number) => void;
        };
      }) => {
        let received = 0;
        params.handlers?.onBegin?.({ size: options.size });
        for (const chunk of options.chunks) {
          received += chunk.byteLength;
          params.handlers?.onChunk?.(chunk, received);
        }
        return {
          cwd: "/work",
          path: "film.mp4",
          name: "film.mp4",
          mime: "video/mp4",
          encoding: "base64" as const,
          size: options.size,
          receivedBytes: options.receivedBytes ?? received,
          truncated: false,
        };
      },
    ),
  };
}

const payload = (byte: number, length: number) => new Uint8Array(length).fill(byte);

function start(params: {
  fileName?: string;
  client: DaemonClient;
  daemonProfile?: HostProfile | undefined;
  activeConnectionId?: string | null;
}) {
  return import("@/stores/download-store").then(({ useDownloadStore }) =>
    useDownloadStore.getState().startDownload({
      serverId: "srv",
      scopeId: "scope",
      fileName: params.fileName ?? "film.mp4",
      path: "film.mp4",
      workspaceRoot: "/work",
      client: params.client,
      daemonProfile: params.daemonProfile === undefined ? RELAY_ONLY_PROFILE : params.daemonProfile,
      activeConnectionId: params.activeConnectionId ?? null,
      requestFileDownloadToken: async () => ({
        token: null,
        fileName: null,
        mimeType: null,
        error: "unused",
      }),
    }),
  );
}

function latestDownload() {
  return import("@/stores/download-store").then(({ useDownloadStore }) => {
    const downloads = [...useDownloadStore.getState().downloads.values()];
    return downloads[downloads.length - 1];
  });
}

beforeEach(async () => {
  vi.resetModules();
  for (const name of fs.names()) {
    // drain the fake filesystem between cases
    fs.files.delete(name);
  }
  const { useDownloadStore } = await import("@/stores/download-store");
  useDownloadStore.setState({ downloads: new Map(), activeDownloadId: null });
});

describe("download transport selection", () => {
  it("downloads a relay-only file over the session socket", async () => {
    const client = streamingClient({ size: 6, chunks: [payload(1, 3), payload(2, 3)] });

    await start({ client: client as unknown as DaemonClient });

    const download = await latestDownload();
    expect(client.streamFile).toHaveBeenCalledTimes(1);
    expect(download.status).toBe("complete");
    expect(download.message ?? "").not.toBe("downloads.hostUnavailable");
    expect(download.localUri).toBe("file://cache/film.mp4");
    expect(fs.contentsOf("film.mp4")).toEqual(new Uint8Array([1, 1, 1, 2, 2, 2]));
  });

  it("still streams on native when the active connection is a direct address", async () => {
    const client = streamingClient({ size: 2, chunks: [payload(7, 2)] });

    await start({
      client: client as unknown as DaemonClient,
      activeConnectionId: "tcp",
      daemonProfile: {
        connections: [
          { id: "tcp", type: "directTcp", host: "192.168.1.5", port: 6767 },
          { id: "relay:relay.example", type: "relay", relayEndpoint: "relay.example" },
        ],
      } as unknown as HostProfile,
    });

    expect(client.streamFile).toHaveBeenCalledTimes(1);
    expect((await latestDownload()).status).toBe("complete");
  });

  it("ignores a directTcp entry that is not the active connection", async () => {
    const client = streamingClient({ size: 2, chunks: [payload(7, 2)] });

    await start({
      client: client as unknown as DaemonClient,
      activeConnectionId: "relay:relay.example",
      daemonProfile: {
        connections: [
          { id: "stale", type: "directTcp", host: "192.168.1.5", port: 6767 },
          { id: "relay:relay.example", type: "relay", relayEndpoint: "relay.example" },
        ],
      } as unknown as HostProfile,
    });

    expect(client.streamFile).toHaveBeenCalledTimes(1);
    expect((await latestDownload()).status).toBe("complete");
  });

  it("reports a missing session instead of claiming the host is unavailable", async () => {
    const client = streamingClient({ size: 1, chunks: [] });

    await start({ client: null as unknown as DaemonClient });

    const download = await latestDownload();
    expect(client.streamFile).not.toHaveBeenCalled();
    expect(download.status).toBe("error");
    expect(download.message).toBe("downloads.notConnected");
  });
});

describe("download integrity", () => {
  it("fails a transfer that stops short of the announced size and removes the partial file", async () => {
    const client = streamingClient({ size: 6, chunks: [payload(1, 3)], receivedBytes: 3 });

    await start({ client: client as unknown as DaemonClient });

    const download = await latestDownload();
    expect(download.status).toBe("error");
    expect(download.message).toBe("downloads.incomplete");
    expect(fs.names()).not.toContain("film.mp4");
  });

  it("keeps both files when two downloads of the same name run together", async () => {
    const first = streamingClient({ size: 2, chunks: [payload(1, 2)] });
    const second = streamingClient({ size: 2, chunks: [payload(2, 2)] });

    await Promise.all([
      start({ client: first as unknown as DaemonClient }),
      start({ client: second as unknown as DaemonClient }),
    ]);

    expect(fs.names().sort()).toEqual(["film (1).mp4", "film.mp4"]);
    expect(fs.contentsOf("film.mp4")).toEqual(new Uint8Array([1, 1]));
    expect(fs.contentsOf("film (1).mp4")).toEqual(new Uint8Array([2, 2]));
  });
});
