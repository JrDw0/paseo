import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HostProfile } from "@/types/host-connection";

/**
 * The web endpoint path hands the file to the browser. It must fetch the bytes and save
 * a Blob, not point the window at the URL: the app runs on `paseo://app` (or another
 * origin than the host), so a link navigates the whole window away and lets a proxy's 401
 * or 404 page replace the app.
 */

vi.mock("@/constants/platform", () => ({ isNative: false, isWeb: true }));

vi.mock("@/i18n/i18next", () => ({
  i18n: {
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
  },
}));

vi.mock("expo-file-system", () => ({
  File: function File() {},
  Paths: { cache: { uri: "file://cache/" }, document: null },
}));

vi.mock("expo-file-system/legacy", () => ({
  StorageAccessFramework: {
    requestDirectoryPermissionsAsync: vi.fn(async () => ({ granted: false })),
  },
}));

vi.mock("expo-sharing", () => ({
  isAvailableAsync: vi.fn(async () => false),
  shareAsync: vi.fn(async () => {}),
}));

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: { getItem: async () => null, setItem: async () => {}, removeItem: async () => {} },
}));

vi.mock("../../modules/paseo-downloads/src/index", () => ({
  copyLocalFileToSafDocument: vi.fn(async () => {}),
  openLocalFileInViewer: vi.fn(async () => {}),
}));

function profileWith(endpoint: string): HostProfile {
  return {
    connections: [{ id: "tcp", type: "directTcp", endpoint }],
  } as unknown as HostProfile;
}

interface Call {
  url: string;
  init: RequestInit | undefined;
}

function start(options: { endpoint: string; respond: () => Response | Promise<Response> }): {
  calls: Call[];
  download: Promise<unknown>;
} {
  const calls: Call[] = [];
  const download = import("@/stores/download-store").then(async ({ useDownloadStore }) => {
    await useDownloadStore.getState().startDownload({
      serverId: "srv",
      scopeId: "scope",
      fileName: "film.mp4",
      path: "film.mp4",
      workspaceRoot: "/work",
      client: null,
      daemonProfile: profileWith(options.endpoint),
      activeConnectionId: "tcp",
      requestFileDownloadToken: async () => ({
        token: "tok",
        fileName: "film.mp4",
        mimeType: "video/mp4",
        error: null,
      }),
      fetchFile: (async (url: string, init?: RequestInit) => {
        calls.push({ url, init });
        return options.respond();
      }) as unknown as typeof fetch,
    });
    const downloads = [...useDownloadStore.getState().downloads.values()];
    return downloads[downloads.length - 1];
  });
  return { calls, download };
}

beforeEach(() => {
  vi.resetModules();
});

describe("web endpoint download", () => {
  it("fetches the file instead of navigating the window to it", async () => {
    const { calls, download } = start({
      endpoint: "10.0.0.5:6767",
      respond: () => new Response("bytes", { status: 200 }),
    });

    expect(await download).toMatchObject({ status: "complete" });
    expect(calls).toHaveLength(1);
    expect(calls[0].init).toEqual({
      credentials: "include",
      redirect: "error",
      headers: undefined,
    });

    const url = new URL(calls[0].url);
    expect(url.pathname).toBe("/api/files/download");
    expect(url.searchParams.get("token")).toBe("tok");
    expect(url.username).toBe("");
    expect(url.password).toBe("");
  });

  it("sends credentials from a legacy endpoint as a header, never in the URL", async () => {
    const { calls, download } = start({
      endpoint: "me:secret@10.0.0.5:6767",
      respond: () => new Response("bytes", { status: 200 }),
    });

    expect(await download).toMatchObject({ status: "complete" });
    const url = new URL(calls[0].url);
    expect(url.username).toBe("");
    expect(url.password).toBe("");
    expect(calls[0].init?.headers).toEqual({
      Authorization: `Basic ${btoa("me:secret")}`,
    });
  });

  it("fails with the HTTP status when a proxy rejects the download", async () => {
    const { download } = start({
      endpoint: "10.0.0.5:6767",
      respond: () => new Response("<h1>401</h1>", { status: 401 }),
    });

    expect(await download).toMatchObject({
      status: "error",
      message: 'downloads.httpFailed:{"status":401}',
    });
  });

  it("fails with a readable message when the request cannot reach the host", async () => {
    const { download } = start({
      endpoint: "10.0.0.5:6767",
      respond: () => {
        throw new TypeError("Failed to fetch");
      },
    });

    expect(await download).toMatchObject({
      status: "error",
      message: "downloads.failed",
    });
  });
});
