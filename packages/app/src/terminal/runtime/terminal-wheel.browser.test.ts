import { afterEach, describe, expect, it } from "vitest";
import "@xterm/xterm/css/xterm.css";
import { TerminalEmulatorRuntime } from "./terminal-emulator-runtime";

// The terminal owns the wheel while the pointer is over it. xterm's scrollable element
// calls preventDefault only on the events it actually scrolled with, so the leftovers —
// a buffer that fits the viewport, a scroll already at its edge — kept bubbling and the
// page behind the pane scrolled instead. These tests mount xterm inside a scrollable
// ancestor and assert the runtime consumes exactly the leftovers, nothing more.

interface XtermWindow {
  __paseoTerminal?: {
    write(data: string): void;
    element: HTMLElement;
    buffer: { active: { viewportY: number } };
  };
}

interface MountedTerminal {
  scroller: HTMLDivElement;
  root: HTMLDivElement;
  host: HTMLDivElement;
  runtime: TerminalEmulatorRuntime;
  wheel(input: { target: EventTarget; deltaY?: number; ctrlKey?: boolean }): {
    defaultPrevented: boolean;
    reachedDocument: boolean;
  };
  terminal(): NonNullable<XtermWindow["__paseoTerminal"]>;
}

const mountedTerminals: MountedTerminal[] = [];

function createTerminalInScroller(): MountedTerminal {
  const scroller = document.createElement("div");
  scroller.style.position = "fixed";
  scroller.style.left = "0";
  scroller.style.top = "0";
  scroller.style.width = "800px";
  scroller.style.height = "320px";
  scroller.style.overflowY = "scroll";

  // Tall filler: the ancestor has room to scroll, so an event that escapes the terminal
  // would move the page.
  const stack = document.createElement("div");
  stack.style.height = "2000px";
  scroller.appendChild(stack);

  const root = document.createElement("div");
  root.style.width = "720px";
  root.style.height = "280px";
  const host = document.createElement("div");
  host.style.width = "100%";
  host.style.height = "100%";
  root.appendChild(host);
  stack.appendChild(root);
  document.body.appendChild(scroller);

  const runtime = new TerminalEmulatorRuntime();
  runtime.mount({
    root,
    host,
    initialSnapshot: null,
    scrollback: 10_000,
    theme: { background: "#0b0b0b", foreground: "#e6e6e6", cursor: "#e6e6e6" },
  });

  const mounted: MountedTerminal = {
    scroller,
    root,
    host,
    runtime,
    wheel: ({ target, deltaY = 120, ctrlKey = false }) => {
      const event = new WheelEvent("wheel", {
        deltaY,
        deltaMode: 0,
        ctrlKey,
        bubbles: true,
        cancelable: true,
      });
      let reachedDocument = false;
      const listener = () => {
        reachedDocument = true;
      };
      // Stands in for the window-level listeners the app keeps (client activity
      // tracking): the guard cancels the default scroll, it does not mute the event.
      document.addEventListener("wheel", listener, { passive: true });
      target.dispatchEvent(event);
      document.removeEventListener("wheel", listener);
      return { defaultPrevented: event.defaultPrevented, reachedDocument };
    },
    terminal: () => {
      const terminal = (window as XtermWindow).__paseoTerminal;
      if (!terminal) {
        throw new Error("Expected xterm to be mounted");
      }
      return terminal;
    },
  };
  mountedTerminals.push(mounted);
  return mounted;
}

async function waitForXterm(): Promise<void> {
  const startedAt = performance.now();
  while ((window as XtermWindow).__paseoTerminal === undefined) {
    if (performance.now() - startedAt > 2_000) {
      throw new Error("Timed out waiting for xterm to mount");
    }
    await new Promise((resolve) => {
      requestAnimationFrame(() => resolve(null));
    });
  }
}

function writeLines(terminal: ReturnType<MountedTerminal["terminal"]>, count: number): void {
  for (let index = 0; index < count; index += 1) {
    terminal.write(`line ${index}\r\n`);
  }
}

afterEach(() => {
  for (const mounted of mountedTerminals.splice(0)) {
    mounted.runtime.unmount();
    mounted.scroller.remove();
  }
});

describe("terminal wheel ownership", () => {
  it("consumes a wheel event the terminal cannot scroll", async () => {
    const mounted = createTerminalInScroller();
    await waitForXterm();
    const terminal = mounted.terminal();
    writeLines(terminal, 3);

    const result = mounted.wheel({ target: terminal.element, deltaY: -240 });

    // Three lines never overflow the viewport, so xterm leaves the event and the guard
    // takes it. Before the guard this is the case that scrolled the Paseo layout.
    expect(result.defaultPrevented).toBe(true);
    expect(terminal.buffer.active.viewportY).toBe(0);
  });

  it("consumes a wheel event over the surface padding beside the buffer", async () => {
    const mounted = createTerminalInScroller();
    await waitForXterm();

    const result = mounted.wheel({ target: mounted.root, deltaY: 240 });

    expect(result.defaultPrevented).toBe(true);
  });

  it("still lets the consumed wheel event reach window listeners", async () => {
    const mounted = createTerminalInScroller();
    await waitForXterm();

    const result = mounted.wheel({ target: mounted.host, deltaY: -240 });

    expect(result.defaultPrevented).toBe(true);
    expect(result.reachedDocument).toBe(true);
  });

  it("passes Ctrl+wheel through for trackpad pinch-zoom", async () => {
    const mounted = createTerminalInScroller();
    await waitForXterm();

    const result = mounted.wheel({ target: mounted.host, deltaY: -240, ctrlKey: true });

    expect(result.defaultPrevented).toBe(false);
  });

  it("leaves a wheel event outside the terminal surface alone", async () => {
    const mounted = createTerminalInScroller();
    await waitForXterm();

    const result = mounted.wheel({ target: mounted.scroller, deltaY: 240 });

    expect(result.defaultPrevented).toBe(false);
  });
});
