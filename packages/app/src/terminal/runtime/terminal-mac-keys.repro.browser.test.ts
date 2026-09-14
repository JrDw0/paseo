import { afterEach, describe, expect, it, vi } from "vitest";
import { encodeTerminalKeyInput } from "@getpaseo/protocol/terminal-key-input";
import { DEFAULT_TERMINAL_INPUT_MODE_STATE } from "@getpaseo/protocol/terminal-input-mode";
import { TerminalEmulatorRuntime } from "./terminal-emulator-runtime";

vi.mock("@xterm/addon-webgl", () => ({
  WebglAddon: class WebglAddon {
    activate(): void {}
    dispose(): void {}
    onContextLoss(): void {}
  },
}));

// macOS Cmd/Option chords are encoded by the emulator runtime itself (xterm.js sends
// nothing for Cmd chords, and its Option chords land on `CSI 1;n D/C` sequences zsh leaves
// unbound, leaking a bare letter into the line). utils/terminal-keys.ts owns the table;
// these tests drive the real xterm with keydown events and assert the exact bytes that
// would reach the PTY.

interface TerminalKeyRecord {
  key: string;
  ctrl: boolean;
  shift: boolean;
  alt: boolean;
  meta: boolean;
}

interface MountedTerminal {
  host: HTMLDivElement;
  root: HTMLDivElement;
  runtime: TerminalEmulatorRuntime;
  /** Everything that would reach the PTY, mirroring the terminal-pane dispatch. */
  wire(): string;
}

const mountedTerminals: MountedTerminal[] = [];

function createTerminalHost(): MountedTerminal {
  const root = document.createElement("div");
  root.style.width = "720px";
  root.style.height = "360px";
  root.style.position = "fixed";
  root.style.left = "0";
  root.style.top = "0";

  const host = document.createElement("div");
  host.style.width = "100%";
  host.style.height = "100%";
  root.appendChild(host);
  document.body.appendChild(root);

  const inputs: string[] = [];
  const terminalKeys: TerminalKeyRecord[] = [];
  const runtime = new TerminalEmulatorRuntime();
  runtime.setCallbacks({
    callbacks: {
      onInput: (data) => {
        inputs.push(data);
      },
      onTerminalKey: (key) => {
        terminalKeys.push(key);
      },
    },
  });
  runtime.mount({
    root,
    host,
    initialSnapshot: null,
    scrollback: 10_000,
    // Pin the platform: CI runs browser tests on Linux, and these assertions
    // must not depend on the host OS.
    isMac: true,
    theme: { background: "#0b0b0b", foreground: "#e6e6e6", cursor: "#e6e6e6" },
  });

  const mounted: MountedTerminal = {
    host,
    root,
    runtime,
    wire: () => {
      let out = "";
      for (const key of terminalKeys) {
        out += encodeTerminalKeyInput(
          { key: key.key, ctrl: key.ctrl, shift: key.shift, alt: key.alt, meta: key.meta },
          { inputMode: DEFAULT_TERMINAL_INPUT_MODE_STATE },
        );
      }
      return inputs.join("") + out;
    },
  };
  mountedTerminals.push(mounted);
  return mounted;
}

async function waitForXterm(timeoutMs = 2_000): Promise<void> {
  const startedAt = performance.now();
  while (window.__paseoTerminal === undefined) {
    if (performance.now() - startedAt > timeoutMs) {
      throw new Error("Timed out waiting for xterm to mount");
    }
    await new Promise((resolve) => {
      requestAnimationFrame(() => resolve(null));
    });
  }
}

// xterm dispatches keydown on keyCode, which the KeyboardEvent constructor ignores,
// so synthetic events must stamp it explicitly.
function fireKey(
  host: HTMLElement,
  input: {
    key: string;
    keyCode: number;
    shiftKey?: boolean;
    ctrlKey?: boolean;
    altKey?: boolean;
    metaKey?: boolean;
  },
): void {
  const textarea = host.querySelector<HTMLTextAreaElement>("textarea");
  if (!textarea) {
    throw new Error("Expected xterm textarea to be mounted");
  }
  textarea.focus();
  const event = new KeyboardEvent("keydown", {
    key: input.key,
    shiftKey: input.shiftKey ?? false,
    ctrlKey: input.ctrlKey ?? false,
    altKey: input.altKey ?? false,
    metaKey: input.metaKey ?? false,
    bubbles: true,
    cancelable: true,
  });
  Object.defineProperty(event, "keyCode", { value: input.keyCode });
  Object.defineProperty(event, "which", { value: input.keyCode });
  textarea.dispatchEvent(event);
}

const KEY = {
  Left: { key: "ArrowLeft", keyCode: 37 },
  Right: { key: "ArrowRight", keyCode: 39 },
  Up: { key: "ArrowUp", keyCode: 38 },
  Down: { key: "ArrowDown", keyCode: 40 },
  Backspace: { key: "Backspace", keyCode: 8 },
  Delete: { key: "Delete", keyCode: 46 },
} as const;

afterEach(() => {
  for (const mounted of mountedTerminals.splice(0)) {
    mounted.runtime.unmount();
    mounted.root.remove();
  }
});

describe("terminal mac arrow keys", () => {
  it("sends Option+Left/Right to the PTY as Meta-letter word motions", async () => {
    const mounted = createTerminalHost();
    await waitForXterm();

    fireKey(mounted.host, { ...KEY.Left, altKey: true });
    fireKey(mounted.host, { ...KEY.Right, altKey: true });

    // zsh/readline bind ESC-b/ESC-f to word motion; xterm's ESC[1;3D is unbound
    // there and leaks a literal "D" into the line.
    expect(mounted.wire()).toBe("\x1bb\x1bf");
  });

  it("sends Cmd+arrows to the PTY as line navigation", async () => {
    const mounted = createTerminalHost();
    await waitForXterm();

    fireKey(mounted.host, { ...KEY.Left, metaKey: true });
    fireKey(mounted.host, { ...KEY.Right, metaKey: true });
    fireKey(mounted.host, { ...KEY.Up, metaKey: true });
    fireKey(mounted.host, { ...KEY.Down, metaKey: true });

    // Ctrl-A/Ctrl-E for line ends, plain arrows for history, matching iTerm2's
    // natural-text-editing preset. xterm emits nothing for Cmd arrows on its own.
    expect(mounted.wire()).toBe("\x01\x05\x1b[A\x1b[B");
  });

  it("sends Cmd+Delete to the PTY as Ctrl-U kill-line", async () => {
    const mounted = createTerminalHost();
    await waitForXterm();

    fireKey(mounted.host, { ...KEY.Backspace, metaKey: true });

    // xterm alone would emit a bare \x7f here, eating one character instead of the
    // whole line; macOS line editors bind Cmd+Delete to kill-line.
    expect(mounted.wire()).toBe("\x15");
  });

  it("sends Cmd+forward Delete to the PTY as Ctrl-K", async () => {
    const mounted = createTerminalHost();
    await waitForXterm();

    fireKey(mounted.host, { ...KEY.Delete, metaKey: true });

    expect(mounted.wire()).toBe("\x0b");
  });

  it("sends Option+Shift+Left/Right as the same word motions as Option+arrow", async () => {
    const mounted = createTerminalHost();
    await waitForXterm();

    fireKey(mounted.host, { ...KEY.Left, altKey: true, shiftKey: true });
    fireKey(mounted.host, { ...KEY.Right, altKey: true, shiftKey: true });

    // xterm would send the unbound `CSI 1;4 D/C`, leaking a literal D/C into the line.
    expect(mounted.wire()).toBe("\x1bb\x1bf");
  });

  it("sends Option+Delete to the PTY as Meta-d kill-word", async () => {
    const mounted = createTerminalHost();
    await waitForXterm();

    fireKey(mounted.host, { ...KEY.Delete, altKey: true });

    expect(mounted.wire()).toBe("\x1bd");
  });

  it("leaves shift-selection and unmodified arrows on their existing paths", async () => {
    const mounted = createTerminalHost();
    await waitForXterm();

    fireKey(mounted.host, { ...KEY.Left, metaKey: true, shiftKey: true });
    fireKey(mounted.host, { ...KEY.Left });

    // Cmd+Shift+arrow stays unclaimed for the app-level pane-focus shortcut;
    // the plain arrow falls through to xterm unchanged.
    expect(mounted.wire()).toBe("\x1b[D");
  });
});
