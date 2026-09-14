export interface PendingTerminalModifiers {
  ctrl: boolean;
  shift: boolean;
  alt: boolean;
}

const MODIFIER_DOM_KEYS = new Set(["Control", "Shift", "Alt", "Meta", "AltGraph", "OS"]);

const DOM_KEY_ALIASES: Record<string, string> = {
  Esc: "Escape",
  Left: "ArrowLeft",
  Right: "ArrowRight",
  Up: "ArrowUp",
  Down: "ArrowDown",
  Del: "Delete",
  Spacebar: " ",
  Space: " ",
};

const SUPPORTED_SPECIAL_KEYS = new Set([
  "Enter",
  "Tab",
  "Backspace",
  "Escape",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "Insert",
  "Delete",
  "PageUp",
  "PageDown",
  "F1",
  "F2",
  "F3",
  "F4",
  "F5",
  "F6",
  "F7",
  "F8",
  "F9",
  "F10",
  "F11",
  "F12",
]);

export function isTerminalModifierDomKey(rawKey: string): boolean {
  return MODIFIER_DOM_KEYS.has(rawKey);
}

export function normalizeDomTerminalKey(rawKey: string): string | null {
  if (!rawKey) {
    return null;
  }

  const key = DOM_KEY_ALIASES[rawKey] ?? rawKey;
  if (key === "Unidentified" || key === "Dead" || key === "Compose" || key === "Process") {
    return null;
  }

  if (key.length === 1) {
    return key;
  }

  if (SUPPORTED_SPECIAL_KEYS.has(key)) {
    return key;
  }

  return null;
}

export function normalizeTerminalTransportKey(key: string): string {
  if (key.length === 1) {
    return key.toLowerCase();
  }
  return key;
}

export function hasPendingTerminalModifiers(modifiers: PendingTerminalModifiers): boolean {
  return modifiers.ctrl || modifiers.shift || modifiers.alt;
}

interface AppleHandheldDetectionInput {
  userAgent: string | null | undefined;
  platform: string | null | undefined;
  maxTouchPoints: number | null | undefined;
}

// iPadOS 13+ WKWebView reports navigator.platform="MacIntel" and a Mac UA string. Distinguish
// iPad/iPhone from real macOS via maxTouchPoints, which is 0 on macOS and >1 on iPadOS/iOS.
export function isAppleHandheldPlatform(input: AppleHandheldDetectionInput): boolean {
  const userAgent = input.userAgent ?? "";
  const platform = input.platform ?? "";
  const touchPoints = input.maxTouchPoints ?? 0;
  if (/iPad|iPhone|iPod/.test(userAgent)) {
    return true;
  }
  if (/Mac/i.test(platform) && touchPoints > 1) {
    return true;
  }
  return false;
}

export function shouldInterceptDomTerminalKey(args: {
  key: string;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  pendingModifiers: PendingTerminalModifiers;
  enhancedInputActive?: boolean;
  isAppleHandheld?: boolean;
}): boolean {
  if (hasPendingTerminalModifiers(args.pendingModifiers)) {
    return true;
  }
  if (args.key === "Enter" && (args.shiftKey || args.ctrlKey || args.altKey || args.metaKey)) {
    return Boolean(args.enhancedInputActive);
  }
  // COMPAT(xterm-ipad-ctrl-c): WebKit sends keyCode=13 for hardware-kbd Ctrl+C on iPad, so
  // xterm.js emits \r instead of \x03. Upstream: xtermjs/xterm.js#5721, targeting xterm.js 7.0.0.
  // Drop this block and the isAppleHandheld plumbing once @xterm/xterm is bumped past it.
  if (
    args.isAppleHandheld &&
    args.ctrlKey &&
    !args.metaKey &&
    !args.altKey &&
    !args.shiftKey &&
    (args.key === "c" || args.key === "C")
  ) {
    return true;
  }
  return false;
}

export function mergeTerminalModifiers(args: {
  pendingModifiers: PendingTerminalModifiers;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
}): {
  ctrl: boolean;
  shift: boolean;
  alt: boolean;
  meta: boolean;
} {
  const { pendingModifiers, ctrlKey, shiftKey, altKey, metaKey } = args;
  return {
    ctrl: ctrlKey || pendingModifiers.ctrl,
    shift: shiftKey || pendingModifiers.shift,
    alt: altKey || pendingModifiers.alt,
    meta: metaKey,
  };
}

export interface MacTerminalChord {
  /** Normalized DOM key, e.g. `ArrowLeft`. */
  key: string;
  /** Option must be held (true) or released (false). */
  option: boolean;
  /** Cmd must be held (true) or released (false). */
  command: boolean;
  /** Keep matching with Shift held, because Shift does not change the motion. */
  allowShift?: boolean;
  resolve: (applicationCursorKeys: boolean) => string;
}

function arrowCsi(finalByte: string, applicationCursorKeys?: boolean): string {
  return applicationCursorKeys ? `\x1bO${finalByte}` : `\x1b[${finalByte}`;
}

export interface MacTerminalKeyInput {
  key: string;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  applicationCursorKeys?: boolean;
}

// macOS owns Cmd- and Option- chords at the terminal-emulator layer; xterm.js encodes
// none of them. `evaluateKeyboardEvent` `break`s on Cmd arrows (sends nothing), sends a
// lone Cmd as nothing at all on macOS, and encodes Option arrows as `CSI 1;3 D/C`, which
// zle and readline leave unbound — the trailing byte then leaks into the line as a literal
// "D". The sequences below follow the Terminal.app / iTerm2 "natural text editing"
// vocabulary, which every line editor (zle, readline, vim) binds out of the box.
//
// Anything Paseo claims for itself never reaches this table: the global shortcut handler
// listens on window in the capture phase and stops the event first.
// `keyboard-shortcuts.test.ts` pins that no app binding shadows a chord here.
export const MAC_TERMINAL_CHORDS: readonly MacTerminalChord[] = [
  // Cmd+arrows: line ends left/right, plain arrows up/down for history.
  { key: "ArrowLeft", option: false, command: true, resolve: () => "\x01" },
  { key: "ArrowRight", option: false, command: true, resolve: () => "\x05" },
  { key: "ArrowUp", option: false, command: true, resolve: (app) => arrowCsi("A", app) },
  { key: "ArrowDown", option: false, command: true, resolve: (app) => arrowCsi("B", app) },
  // Cmd+Delete kills the line, Cmd+Fn+Delete kills the rest of it. xterm would send a
  // single \x7f for either and eat one character.
  { key: "Backspace", option: false, command: true, resolve: () => "\x15" },
  { key: "Delete", option: false, command: true, resolve: () => "\x0b" },
  // Option+arrows: Meta-letter word motion. Shift rides along — macOS keeps the same
  // motion for Option-Shift, and xterm's `CSI 1;4 D/C` is unbound like `CSI 1;3 D/C`.
  { key: "ArrowLeft", option: true, command: false, allowShift: true, resolve: () => "\x1bb" },
  { key: "ArrowRight", option: true, command: false, allowShift: true, resolve: () => "\x1bf" },
  // Option+Delete: kill forward. xterm sends `CSI 3;3~`, which nothing binds.
  // Option+Backspace is left to xterm: it already sends `ESC \x7f`, which zle and
  // readline both bind to backward-kill-word.
  { key: "Delete", option: true, command: false, allowShift: true, resolve: () => "\x1bd" },
];

// Match on the exact modifier shape so a chord never steals a combo the shell or an
// application reads through xterm (Ctrl chords, Cmd+Shift selection, Cmd+Option).
export function resolveMacTerminalKeySequence(args: MacTerminalKeyInput): string | null {
  if (args.ctrlKey) {
    return null;
  }
  const chord = MAC_TERMINAL_CHORDS.find(
    (entry) =>
      entry.key === args.key &&
      entry.option === args.altKey &&
      entry.command === args.metaKey &&
      (!args.shiftKey || entry.allowShift === true),
  );
  return chord ? chord.resolve(args.applicationCursorKeys === true) : null;
}

export function mapTerminalDataToKey(data: string): string | null {
  if (!data || data.length !== 1) {
    return null;
  }

  if (data === "\r" || data === "\n") {
    return "Enter";
  }
  if (data === "\t") {
    return "Tab";
  }
  if (data === "\x7f" || data === "\b") {
    return "Backspace";
  }
  if (data === "\x1b") {
    return "Escape";
  }

  const code = data.charCodeAt(0);
  // Only map printable ASCII for modifier fallback; keep control bytes raw.
  if (code >= 0x20 && code <= 0x7e) {
    return data;
  }

  return null;
}

export function resolvePendingModifierDataInput(args: {
  data: string;
  pendingModifiers: PendingTerminalModifiers;
}):
  | {
      mode: "key";
      key: string;
      clearPendingModifiers: true;
    }
  | {
      mode: "raw";
      clearPendingModifiers: boolean;
    } {
  if (!hasPendingTerminalModifiers(args.pendingModifiers)) {
    return {
      mode: "raw",
      clearPendingModifiers: false,
    };
  }

  const mappedKey = mapTerminalDataToKey(args.data);
  if (!mappedKey) {
    return {
      mode: "raw",
      clearPendingModifiers: true,
    };
  }

  return {
    mode: "key",
    key: mappedKey,
    clearPendingModifiers: true,
  };
}
