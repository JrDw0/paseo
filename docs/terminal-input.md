# Terminal input

Keystrokes and wheel events over a terminal pane pass through several owners. Each owns a
slice, and the split is the design — read this before adding a shortcut or touching
emulator input.

## Who gets the key

1. **Paseo shortcuts** — `packages/app/src/hooks/use-keyboard-shortcuts.ts` listens on
   `window` in the capture phase and stops the event on a match, so it wins every chord it
   claims. A binding fires while the terminal is focused unless it sets
   `when: { terminal: false }`. There is no signal when you get this wrong: the shortcut
   works, and the shell just quietly stops receiving keys.
2. **The chord table** — `MAC_TERMINAL_CHORDS` in `packages/app/src/utils/terminal-keys.ts`
   encodes the Cmd/Option chords xterm cannot. `evaluateKeyboardEvent` breaks on Cmd arrows
   and sends nothing at all for a lone Cmd on macOS; it encodes Option chords as
   `CSI 1;n D/C`, which zle and readline leave unbound, so the trailing byte lands in the
   line as a literal `D`. The bytes follow Terminal.app / iTerm2 "natural text editing" so
   zle, readline, and vim all bind them without setup. Match on the exact modifier shape —
   adding Shift or Ctrl to an entry hands the chord back to xterm, which is what leaves
   Cmd+Shift+arrows for pane focus.
3. **xterm** — everything else.

`src/keyboard/keyboard-shortcuts.test.ts` fails if a binding shadows a table chord.
`src/terminal/runtime/terminal-mac-keys.repro.browser.test.ts` pins the bytes that reach the
PTY.

## Who gets the wheel

xterm's scrollable element calls `preventDefault` only on events it scrolled with — it leaves
`alwaysConsumeMouseWheel` off and the Viewport never sets it. A buffer that fits the viewport,
or a scroll already at either edge, keeps bubbling and the browser scroll-chains it into the
Paseo layout behind the pane.

`setupWheelGuard` in `packages/app/src/terminal/runtime/terminal-emulator-runtime.ts`
consumes what reaches the pane root unconsumed. Two carve-outs are load-bearing: Ctrl+wheel
passes through for trackpad pinch-zoom, and the guard calls `preventDefault` without
`stopPropagation` so window-level wheel listeners such as client activity tracking keep
firing. `src/terminal/runtime/terminal-wheel.browser.test.ts` covers both.

`.xterm-viewport` is inert in xterm 6 — scrolling moved to `.xterm-scrollable-element` — so
`overscroll-behavior` on the legacy node does nothing. CSS will not contain the chain here,
only consumption will.

## Native

iOS and Android render the grid through `packages/app/modules/paseo-terminal`; xterm there
runs headless and only produces frames. Input still starts in this runtime, so the shortcut
capture phase and the chord table apply unchanged. See
[docs/terminal-rendering.md](terminal-rendering.md) for the native view.
