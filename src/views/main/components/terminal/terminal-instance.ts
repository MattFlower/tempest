import { Terminal } from "@xterm/xterm";
import { WebglAddon } from "@xterm/addon-webgl";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { SearchAddon } from "@xterm/addon-search";
import { SerializeAddon } from "@xterm/addon-serialize";
import { ProgressAddon } from "@xterm/addon-progress";
import { ImageAddon } from "@xterm/addon-image";
import { api, openUrlInNewBrowserPane } from "../../state/rpc-client";
import { getTerminalTheme, getCurrentTheme } from "../../state/theme";

export class TerminalInstance {
  readonly terminal: Terminal;
  readonly fitAddon: FitAddon;
  readonly searchAddon: SearchAddon;
  readonly serializeAddon: SerializeAddon;
  readonly progressAddon: ProgressAddon;
  private webglAddon: WebglAddon | null = null;
  private webglDisabledByContextLoss = false;
  private resizeObserver: ResizeObserver | null = null;
  private resizeDebounceTimer: number | null = null;
  private focusListenerCleanup: (() => void) | null = null;
  private _cwd: string | undefined;
  private _promptMarks: { promptLine: number; exitCode: number | undefined; commandLine?: string }[] = [];
  private _lastNavLine: number = -1; // line we last navigated to, -1 = at bottom
  onCwdChange: ((cwd: string) => void) | null = null;
  onOscNotification: ((title: string, body?: string) => void) | null = null;

  constructor(
    readonly id: string,
    readonly container: HTMLElement,
    private onInput: (data: string) => void,
    private onResizeCallback: (cols: number, rows: number) => void,
  ) {
    this.terminal = new Terminal({
      allowTransparency: false,
      smoothScrollDuration: 0,
      scrollback: 10000,
      cursorBlink: true,
      cursorStyle: "block",

      fontSize: 14,
      fontFamily:
        '"MesloLGS Nerd Font", "SF Mono", Menlo, Monaco, "Courier New", monospace',
      lineHeight: 1.2,
      fontWeight: "normal",
      fontWeightBold: "bold",

      macOptionIsMeta: true,
      macOptionClickForcesSelection: true,

      drawBoldTextInBrightColors: false,
      minimumContrastRatio: 1,

      // OSC 8 hyperlinks: Cmd+click opens in a new Tempest browser pane,
      // plain click opens in the system browser.
      linkHandler: {
        activate: (event: MouseEvent, uri: string) => this.activateUrl(event, uri),
      },

      theme: getTerminalTheme(getCurrentTheme()),
    });

    this.fitAddon = new FitAddon();
    this.progressAddon = new ProgressAddon();
    this.serializeAddon = new SerializeAddon();
    this.terminal.loadAddon(this.fitAddon);
    this.terminal.loadAddon(
      new WebLinksAddon((event, uri) => this.activateUrl(event, uri)),
    );
    this.searchAddon = new SearchAddon();
    this.terminal.loadAddon(this.searchAddon);
    this.terminal.loadAddon(this.serializeAddon);
    this.terminal.loadAddon(this.progressAddon);

    this.terminal.open(container);
    // ImageAddon must load after open() but before WebGL for proper integration.
    // Handles Sixel, iTerm2 IIP (OSC 1337), and Kitty graphics protocol.
    this.terminal.loadAddon(new ImageAddon());
    this.fitAddon.fit();

    // Focus events (CSI ? 1004 h/l): when an app enables sendFocusMode,
    // report focus gain (CSI I) and loss (CSI O) so Neovim, tmux, etc. can react.
    if (this.terminal.element) {
      const el = this.terminal.element;
      const onFocusIn = () => {
        if (this.terminal.modes.sendFocusMode) this.onInput("\x1b[I");
      };
      const onFocusOut = () => {
        if (this.terminal.modes.sendFocusMode) this.onInput("\x1b[O");
      };
      el.addEventListener("focusin", onFocusIn);
      el.addEventListener("focusout", onFocusOut);
      this.focusListenerCleanup = () => {
        el.removeEventListener("focusin", onFocusIn);
        el.removeEventListener("focusout", onFocusOut);
      };
    }

    // Kitty keyboard protocol negotiation.
    // Apps like Claude Code send CSI ? u to query support; we respond so they
    // know we encode modified keys with CSI u.
    const kittyStack: number[] = [];
    let kittyFlags = 0;
    let respondingToQuery = false;
    try {
      this.terminal.parser.registerCsiHandler(
        { prefix: "?", final: "u" },
        () => {
          if (respondingToQuery) return true;
          respondingToQuery = true;
          console.log(`[${this.id}] kitty query → flags=${kittyFlags}`);
          this.onInput(`\x1b[?${kittyFlags}u`);
          setTimeout(() => (respondingToQuery = false), 50);
          return true;
        },
      );
      this.terminal.parser.registerCsiHandler(
        { prefix: ">", final: "u" },
        (params) => {
          kittyStack.push(kittyFlags);
          kittyFlags = (params[0] as number) || 0;
          console.log(`[${this.id}] kitty push → flags=${kittyFlags}`);
          return true;
        },
      );
      this.terminal.parser.registerCsiHandler(
        { prefix: "<", final: "u" },
        (params) => {
          const count = (params[0] as number) || 1;
          for (let i = 0; i < count && kittyStack.length > 0; i++) {
            kittyFlags = kittyStack.pop()!;
          }
          console.log(`[${this.id}] kitty pop → flags=${kittyFlags}`);
          return true;
        },
      );
      this.terminal.parser.registerCsiHandler(
        { prefix: "=", final: "u" },
        (params) => {
          kittyFlags = (params[0] as number) || 0;
          console.log(`[${this.id}] kitty set → flags=${kittyFlags}`);
          return true;
        },
      );
    } catch (e) {
      console.warn(`[${this.id}] Failed to register kitty protocol handlers:`, e);
    }

    // ─── Consume escape sequences not natively handled by xterm.js ───
    // terminal.parser.registerDcsHandler wraps handlers with an internal Xi
    // class that accumulates DCS data and calls the handler as a FUNCTION
    // (data: string, params: number[]) => boolean. Do NOT pass objects.
    try {
      // OSC 7: Working directory notification — parse CWD from file:// URL
      this.terminal.parser.registerOscHandler(7, (data) => {
        try {
          const urlStr = data.trim();
          if (urlStr.startsWith("file://")) {
            const url = new URL(urlStr);
            this._cwd = decodeURIComponent(url.pathname);
          } else if (urlStr.startsWith("/")) {
            this._cwd = urlStr;
          }
          if (this._cwd) {
            this.onCwdChange?.(this._cwd);
          }
        } catch {
          // Malformed URL — ignore
        }
        return true;
      });

      // OSC 52: Clipboard write — apps like Neovim, tmux use this to copy to clipboard.
      // Format: OSC 52 ; <target> ; <base64-data> ST
      // We only support write (not read/query) for security.
      this.terminal.parser.registerOscHandler(52, (data) => {
        const semi = data.indexOf(";");
        if (semi < 0) return true;
        const payload = data.slice(semi + 1);
        // "?" means query (read clipboard) — deny silently
        if (payload === "?") return true;
        try {
          const bytes = Uint8Array.from(atob(payload), (c) => c.charCodeAt(0));
          const text = new TextDecoder().decode(bytes);
          // Route through Bun backend (pbcopy) — WebView clipboard API
          // requires user gesture which OSC 52 doesn't have.
          api.clipboardWrite(text);
        } catch {
          // Invalid base64 — ignore
        }
        return true;
      });

      // OSC 133: FinalTerm shell integration (prompt/command/output boundaries)
      // Markers: A=prompt start, B=command start (user typing), C=output start, D=command end
      this.terminal.parser.registerOscHandler(133, (data) => {
        if (!data) return true;
        const marker = data[0];
        switch (marker) {
          case "A": {
            // Prompt start — record the cursor line as a prompt boundary
            const line = this.terminal.buffer.active.cursorY + this.terminal.buffer.active.baseY;
            this._promptMarks.push({ promptLine: line, exitCode: undefined });
            // Prune marks that have scrolled out of the buffer
            const minLine = this.terminal.buffer.active.baseY - (this.terminal.options.scrollback ?? 10000);
            while (this._promptMarks.length > 0 && this._promptMarks[0]!.promptLine < minLine) {
              this._promptMarks.shift();
            }
            break;
          }
          case "D": {
            // Command end — capture exit code (format: "D;exitcode")
            const last = this._promptMarks[this._promptMarks.length - 1];
            if (last) {
              const parts = data.split(";");
              const code = parts[1] !== undefined ? parseInt(parts[1], 10) : undefined;
              last.exitCode = Number.isNaN(code!) ? undefined : code;
            }
            break;
          }
          // B and C are consumed but not tracked (no UI yet)
        }
        return true;
      });

      // OSC 9: Desktop notification (ConEmu format).
      // ProgressAddon handles "9;4" (progress); we handle the rest as notifications.
      this.terminal.parser.registerOscHandler(9, (data) => {
        if (data.startsWith("4")) return false; // let ProgressAddon handle it
        const title = data || "Terminal notification";
        if (this.onOscNotification) {
          this.onOscNotification(title);
        } else {
          api.showNotification(title);
        }
        return true;
      });

      // OSC 99: Kitty notification protocol.
      // Format: "i=<id>:d=<done>[:p=<type>];<text>" where type is "title" or "body".
      this.terminal.parser.registerOscHandler(99, (data) => {
        const semi = data.indexOf(";");
        if (semi < 0) return true;
        const text = data.slice(semi + 1);
        if (!text) return true;
        const meta = data.slice(0, semi);
        const isBody = meta.includes("p=body");
        if (isBody) {
          if (this.onOscNotification) {
            this.onOscNotification("Terminal", text);
          } else {
            api.showNotification("Terminal", text);
          }
        } else {
          if (this.onOscNotification) {
            this.onOscNotification(text);
          } else {
            api.showNotification(text);
          }
        }
        return true;
      });

      // OSC 22: Mouse pointer shape — TUI apps (Textual, Charm) set cursor on hover.
      const cursorMap: Record<string, string> = {
        default: "default", text: "text", pointer: "pointer", hand: "pointer",
        help: "help", wait: "wait", crosshair: "crosshair", move: "move",
        grab: "grab", "not-allowed": "not-allowed", progress: "progress",
        "col-resize": "col-resize", "row-resize": "row-resize",
      };
      this.terminal.parser.registerOscHandler(22, (data) => {
        const name = data.trim();
        if (this.terminal.element) {
          this.terminal.element.style.cursor = cursorMap[name] ?? "";
        }
        return true;
      });

      // OSC 633: VS Code shell integration (superset of OSC 133).
      // Markers: A/B/C/D same as 133, plus E (command text) and P (properties).
      this.terminal.parser.registerOscHandler(633, (data) => {
        if (!data) return true;
        const marker = data[0];
        const params = data.length > 1 && data[1] === ";" ? data.slice(2) : "";
        switch (marker) {
          case "A": {
            const line = this.terminal.buffer.active.cursorY + this.terminal.buffer.active.baseY;
            // Deduplicate with OSC 133: skip if most recent mark is on the same line
            const last = this._promptMarks[this._promptMarks.length - 1];
            if (!last || last.promptLine !== line) {
              this._promptMarks.push({ promptLine: line, exitCode: undefined });
            }
            break;
          }
          case "D": {
            const last = this._promptMarks[this._promptMarks.length - 1];
            if (last) {
              const code = params ? parseInt(params, 10) : undefined;
              last.exitCode = code !== undefined && !Number.isNaN(code) ? code : undefined;
            }
            break;
          }
          case "E": {
            // Command text — unescape \x3b→; and \x0a→\n
            const last = this._promptMarks[this._promptMarks.length - 1];
            if (last) {
              const cmdParts = params.split(";");
              last.commandLine = cmdParts[0]!
                .replace(/\\x3b/g, ";")
                .replace(/\\x0a/g, "\n")
                .replace(/\\\\/g, "\\");
            }
            break;
          }
          case "P": {
            // Property — handle Cwd=<path>
            if (params.startsWith("Cwd=")) {
              this._cwd = params.slice(4);
              this.onCwdChange?.(this._cwd);
            }
            break;
          }
          // B, C consumed without action
        }
        return true;
      });
      // Set terminfo string (DCS +p ...) — consume silently
      this.terminal.parser.registerDcsHandler(
        { intermediates: "+", final: "p" },
        () => true,
      );

      // XTGETTCAP (DCS +q): apps like neovim query terminal capabilities
      // at startup. We must respond or the TUI freezes waiting.
      // Protocol: request  = DCS +q <hex-cap>[;<hex-cap>...] ST
      //           success  = DCS 1+r <hex-cap>=<hex-value> ST
      //           unknown  = DCS 0+r <hex-cap> ST
      const hexEncode = (s: string) =>
        Array.from(s, (c) => c.charCodeAt(0).toString(16)).join("");
      const xtgettcapValues: Record<string, string> = {
        RGB: "8/8/8",         // 24-bit true color
        Se: "\x1b[2 q",       // reset cursor shape
        Ss: "\x1b[%p1%d q",   // set cursor shape
      };
      this.terminal.parser.registerDcsHandler(
        { intermediates: "+", final: "q" },
        (data: string) => {
          const caps = data.split(";");
          for (const hexName of caps) {
            if (!hexName) continue;
            const name = hexName
              .match(/.{1,2}/g)
              ?.map((h) => String.fromCharCode(parseInt(h, 16)))
              .join("") ?? "";
            const value = xtgettcapValues[name];
            if (value !== undefined) {
              this.onInput(`\x1bP1+r${hexName}=${hexEncode(value)}\x1b\\`);
            } else {
              this.onInput(`\x1bP0+r${hexName}\x1b\\`);
            }
          }
          return true;
        },
      );
    } catch (e) {
      console.warn(`[${this.id}] Failed to register escape sequence handlers:`, e);
    }

    // Track keys handled by our custom handler so we can suppress duplicate
    // data from onData (Electrobun WebView may not fully respect preventDefault).
    let suppressNextData: string | null = null;

    this.terminal.onData((data) => {
      // User typed something — reset prompt navigation position
      this._lastNavLine = -1;
      if (suppressNextData !== null) {
        const expected = suppressNextData;
        suppressNextData = null;
        if (data === expected) {
          console.log(`[${this.id}] suppressed duplicate onData: ${JSON.stringify(data)}`);
          return;
        }
      }
      this.onInput(data);
    });
    this.terminal.onResize(({ cols, rows }) =>
      this.onResizeCallback(cols, rows),
    );

    // CSI u keyboard protocol for modified keys xterm.js doesn't encode.
    // Format: ESC [ <keycode> ; <modifier> u
    // Modifier: 1=none, 2=Shift, 3=Alt, 4=Shift+Alt, 5=Ctrl, 6=Ctrl+Shift, 7=Ctrl+Alt, 8=all
    this.terminal.attachCustomKeyEventHandler((event) => {
      if (event.type !== "keydown") return true;

      // Cmd+C: copy selection
      if (event.metaKey && event.key === "c") {
        if (this.terminal.hasSelection()) {
          navigator.clipboard.writeText(this.terminal.getSelection());
          return false;
        }
      }

      // Cmd+V: let the browser handle it so the 'paste' event fires
      if (event.metaKey && event.key === "v") {
        return false;
      }

      // Cmd+F: let the browser handle it so our search bar opens
      if (event.metaKey && event.key === "f") {
        return false;
      }

      // Cmd+Shift+Up/Down: prompt navigation (OSC 133)
      if (event.metaKey && event.shiftKey && event.key === "ArrowUp") {
        this.scrollToPreviousPrompt();
        return false;
      }
      if (event.metaKey && event.shiftKey && event.key === "ArrowDown") {
        this.scrollToNextPrompt();
        return false;
      }

      // Skip meta (Cmd) — OS shortcuts
      if (event.metaKey) return true;

      // Ctrl+letter (a-z): let xterm.js handle natively (ASCII control codes)
      if (event.ctrlKey && !event.shiftKey && !event.altKey) {
        if (event.code >= "KeyA" && event.code <= "KeyZ") {
          return true;
        }
      }

      // Shift+Enter: CSI u for Claude Code newline
      if (event.shiftKey && event.key === "Enter") {
        suppressNextData = "\r";
        this.onInput("\x1b[13;2u");
        return false;
      }

      // CSI u for Ctrl+non-letter keys (Ctrl+/, Ctrl+;, Ctrl+Shift+key, etc.)
      if (event.ctrlKey) {
        const mod = this.csiModifier(event);
        const code = this.csiKeycode(event);
        if (code !== null) {
          this.onInput(`\x1b[${code};${mod}u`);
          return false;
        }
      }

      return true;
    });

    this.setupResizeObserver();
  }

  setWebglEnabled(enabled: boolean) {
    if (!enabled) {
      this.webglAddon?.dispose();
      this.webglAddon = null;
      return;
    }

    if (this.webglAddon || this.webglDisabledByContextLoss) return;

    try {
      const addon = new WebglAddon();
      addon.onContextLoss(() => {
        console.warn(`[${this.id}] WebGL context lost, falling back to DOM`);
        this.webglDisabledByContextLoss = true;
        if (this.webglAddon === addon) {
          this.webglAddon.dispose();
          this.webglAddon = null;
        }
      });
      this.terminal.loadAddon(addon);
      this.webglAddon = addon;
    } catch (e) {
      console.warn(`[${this.id}] WebGL init failed, using DOM renderer:`, e);
      this.webglAddon = null;
    }
  }

  private setupResizeObserver() {
    let lastCols = 0;
    let lastRows = 0;
    this.resizeObserver = new ResizeObserver(() => {
      if (this.resizeDebounceTimer !== null) {
        cancelAnimationFrame(this.resizeDebounceTimer);
      }
      this.resizeDebounceTimer = requestAnimationFrame(() => {
        this.resizeDebounceTimer = null;
        const rect = this.container.getBoundingClientRect();
        if (rect.width < 50 || rect.height < 50) return;

        const dims = this.fitAddon.proposeDimensions();
        if (!dims) return;
        if (dims.cols === lastCols && dims.rows === lastRows) return;
        lastCols = dims.cols;
        lastRows = dims.rows;
        this.fitAddon.fit();
      });
    });
    this.resizeObserver.observe(this.container);
  }

  private csiModifier(e: KeyboardEvent): number {
    let mod = 1;
    if (e.shiftKey) mod += 1;
    if (e.altKey) mod += 2;
    if (e.ctrlKey) mod += 4;
    return mod;
  }

  private csiKeycode(e: KeyboardEvent): number | null {
    if (e.key.length === 1) {
      return e.key.charCodeAt(0);
    }

    const specialKeys: Record<string, number> = {
      Enter: 13,
      Tab: 9,
      Backspace: 127,
      Escape: 27,
      Insert: 2,
      Delete: 3,
      Home: 1,
      End: 4,
      PageUp: 5,
      PageDown: 6,
      F1: 11,
      F2: 12,
      F3: 13,
      F4: 14,
      F5: 15,
      F6: 17,
      F7: 18,
      F8: 19,
      F9: 20,
      F10: 21,
      F11: 23,
      F12: 24,
    };

    // Arrows: CSI 1;mod X
    if (e.key.startsWith("Arrow")) {
      const arrowCodes: Record<string, string> = {
        ArrowUp: "A",
        ArrowDown: "B",
        ArrowRight: "C",
        ArrowLeft: "D",
      };
      const code = arrowCodes[e.key];
      if (code) {
        const mod = this.csiModifier(e);
        this.onInput(`\x1b[1;${mod}${code}`);
        return null;
      }
    }

    // F-keys and nav keys: CSI code;mod ~
    if (
      e.key.startsWith("F") ||
      ["Insert", "Delete", "Home", "End", "PageUp", "PageDown"].includes(
        e.key,
      )
    ) {
      const code = specialKeys[e.key];
      if (code !== undefined) {
        const mod = this.csiModifier(e);
        this.onInput(`\x1b[${code};${mod}~`);
        return null;
      }
    }

    // Enter, Tab, Backspace, Escape: CSI u
    return specialKeys[e.key] ?? null;
  }

  write(data: string) {
    this.terminal.write(data);
  }

  writeBytes(data: Uint8Array) {
    this.terminal.write(data);
  }

  focus() {
    this.terminal.focus();
  }

  blur() {
    this.terminal.blur();
  }

  fit() {
    this.fitAddon.fit();
  }

  proposeDimensions() {
    return this.fitAddon.proposeDimensions();
  }

  get cwd(): string | undefined {
    return this._cwd;
  }

  get promptMarks(): ReadonlyArray<{ promptLine: number; exitCode: number | undefined; commandLine?: string }> {
    return this._promptMarks;
  }

  /** Scroll to the previous prompt boundary (Cmd+Shift+Up). */
  scrollToPreviousPrompt(): boolean {
    if (this._promptMarks.length === 0) return false;

    // First navigation starts from the cursor; subsequent ones continue from last position
    const refLine = this._lastNavLine >= 0
      ? this._lastNavLine
      : this.terminal.buffer.active.baseY + this.terminal.buffer.active.cursorY;

    for (let i = this._promptMarks.length - 1; i >= 0; i--) {
      if (this._promptMarks[i]!.promptLine < refLine) {
        this._lastNavLine = this._promptMarks[i]!.promptLine;
        this.terminal.scrollToLine(this._lastNavLine);
        return true;
      }
    }
    return false;
  }

  /** Scroll to the next prompt boundary (Cmd+Shift+Down). */
  scrollToNextPrompt(): boolean {
    if (this._promptMarks.length === 0 || this._lastNavLine < 0) return false;

    for (const mark of this._promptMarks) {
      if (mark.promptLine > this._lastNavLine) {
        this._lastNavLine = mark.promptLine;
        this.terminal.scrollToLine(this._lastNavLine);
        return true;
      }
    }

    // Past the last mark — return to bottom
    this._lastNavLine = -1;
    this.terminal.scrollToBottom();
    return true;
  }

  /** Serialize terminal scrollback buffer (returns ANSI escape sequence string). */
  serializeScrollback(rows: number = 200): string {
    return this.serializeAddon.serialize({ scrollback: rows });
  }

  /**
   * Read the last `count` logical lines from the active xterm buffer.
   * Joins wrapped rows so long lines aren't broken at viewport width.
   * When `raw` is true, returns ANSI-encoded lines via SerializeAddon.
   */
  readLastLines(count: number = 100, raw = false): { lines: string[]; text: string } {
    const limit = Math.max(1, Math.min(Math.floor(count || 100), 10_000));
    if (raw) {
      const serialized = this.serializeAddon.serialize({ scrollback: limit });
      const rawLines = serialized.replace(/\r\n/g, "\n").split("\n");
      while (rawLines.length > 0 && rawLines[rawLines.length - 1]!.trim() === "") {
        rawLines.pop();
      }
      const lines = rawLines.length <= limit ? rawLines : rawLines.slice(rawLines.length - limit);
      return { lines, text: lines.join("\n") };
    }

    const buf = this.terminal.buffer.active;
    const total = buf.length;
    // Walk backwards from the bottom until we have collected `limit` complete
    // logical lines, joining wrapped physical rows so the first emitted line is
    // never cut off mid-wrap.
    const reversed: string[] = [];
    let end = total - 1;

    // Skip trailing blank rows at the bottom of the viewport.
    while (end >= 0) {
      const line = buf.getLine(end);
      if (line && line.translateToString(true).trim() !== "") break;
      end--;
    }

    let i = end;
    while (i >= 0 && reversed.length < limit) {
      let start = i;
      while (start > 0 && buf.getLine(start)?.isWrapped) {
        start--;
      }
      let joined = "";
      for (let j = start; j <= i; j++) {
        const line = buf.getLine(j);
        if (line) joined += line.translateToString(true);
      }
      reversed.push(joined);
      i = start - 1;
    }

    const lines = reversed.reverse();
    return { lines, text: lines.join("\n") };
  }

  dispose() {
    if (this.resizeDebounceTimer !== null) {
      cancelAnimationFrame(this.resizeDebounceTimer);
    }
    this.resizeObserver?.disconnect();
    this.focusListenerCleanup?.();
    this.webglAddon?.dispose();
    this.terminal.dispose();
  }

  private activateUrl(event: MouseEvent, uri: string) {
    try {
      const url = new URL(uri);
      if (url.protocol !== "http:" && url.protocol !== "https:") return;
      if (event.metaKey) {
        openUrlInNewBrowserPane(uri, this.id);
      } else {
        void api.openExternalUrl(uri).then((result: { success: boolean }) => {
          if (!result.success) window.open(uri, "_blank");
        }).catch(() => {
          window.open(uri, "_blank");
        });
      }
    } catch {
      // Invalid URL — ignore
    }
  }
}
