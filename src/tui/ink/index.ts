/**
 * Public entry point for the Ink TUI.
 *
 * `runInkTUI(config)` mounts the Ink root and returns a promise that
 * resolves when the user exits. Shape mirrors `runInteractive()` in
 * ../../cli/interactive.ts so the CLI can swap renderers by flag.
 */

import * as React from "react";
import { render } from "ink";
import type { Message } from "../../kernel/types.js";
import { createEventStream } from "../../kernel/event-stream.js";
import type { ProviderRegistry } from "../../providers/index.js";
import type { ToolRegistry } from "../../tools/registry.js";
import type { SessionStore, Session } from "../../context/session.js";
import type { DirghaConfig } from "../../cli/config.js";
import { App, VERSION } from "./App.js";
import { renderLogoString } from "./components/Logo.js";
import { minFlushMs } from "./is-small-terminal.js";
import { resolveInputConfig } from "./input/input-config.js";
import {
  mouseDisableSequence,
  mouseEnableSequence,
} from "./input/mouse.js";
import {
  BRACKETED_PASTE_DISABLE,
  BRACKETED_PASTE_ENABLE,
} from "./input/paste.js";
import {
  createDefaultSlashRegistry,
  registerBuiltinSlashCommands,
} from "../../cli/slash.js";

export { App } from "./App.js";
export { Logo } from "./components/Logo.js";
export { StatusBar } from "./components/StatusBar.js";
export { StreamingText } from "./components/StreamingText.js";
export { ToolBox } from "./components/ToolBox.js";
export { ThinkingBlock } from "./components/ThinkingBlock.js";
export { InputBox } from "./components/InputBox.js";
export { ModelPicker, type ModelEntry } from "./components/ModelPicker.js";
export {
  HelpOverlay,
  type HelpSlashCommand,
} from "./components/HelpOverlay.js";
export { AtFileComplete } from "./components/AtFileComplete.js";
export { PasteCollapseView, detectPaste } from "./components/PasteCollapse.js";
export {
  DEFAULT_KEY_BINDINGS,
  DEFAULT_LEADER_KEY,
  KeymapMatcher,
  detectKeymapConflicts,
  exportKeymapConfig,
  inkKeyToEventName,
  normalizeKey,
  parseKeyChord,
  resolveKeymap,
  validateKeymap,
  type InputMode,
  type KeyBinding,
  type KeyEvent,
  type KeyEventKind,
  type KeymapConfig,
  type KeymapConflict,
  type KeymapMatch,
  type ResolvedKeyBinding,
  type ResolvedKeymap,
} from "./input/keymap.js";
export {
  BracketedPasteExtractor,
  PasteBurstDetector,
  PastePlaceholderStore,
  createPastePlaceholder,
  expandPlaceholders,
  formatByteSize,
  parseBracketedPasteStream,
  shouldCollapsePaste,
  stripBracketedPasteMarkers,
  type PasteBurst,
  type PasteBurstOptions,
  type PastePlaceholder,
  type PasteStreamEvent,
} from "./input/paste.js";
export {
  PromptQueue,
  drainPromptQueue,
  editPromptAt,
  enqueuePrompt,
  recallLastPrompt,
  recallPromptAt,
  removeLastPrompt,
  removePromptAt,
  type DrainResult,
  type PromptQueueKind,
  type QueuedPrompt,
} from "./input/prompt-queue.js";
export {
  EditorUnavailableError,
  editTextInExternalEditor,
  parseEditorCommand,
  resolveEditorCommand,
  type EditorCommand,
  type ExternalEditorOptions,
  type ExternalEditorResult,
} from "./input/external-editor.js";
export {
  DEFAULT_MOUSE_CONFIG,
  MOUSE_DISABLE_SEQUENCE,
  MOUSE_ENABLE_SEQUENCE,
  mouseDisableSequence,
  mouseEnableSequence,
  resolveMouseConfig,
  scrollLinesForWheel,
  type MouseConfig,
} from "./input/mouse.js";
export {
  DEFAULT_INPUT_CONFIG,
  DEFAULT_PASTE_THRESHOLD_BYTES,
  resolveInputConfig,
  type DirghaInputConfig,
  type DirghaInputConfigInput,
} from "./input/input-config.js";
export {
  applyVimKey,
  createVimState,
  type VimMode,
  type VimState,
} from "./components/vim-bindings.js";

import type { HelpSlashCommand, ModelEntry } from "./index.js";

// ── Safe stdout write — suppress EPIPE/EIO when terminal pipe breaks ────────
const _origStdoutWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = function safeWrite(chunk: unknown): boolean {
  try { return _origStdoutWrite(chunk as any); }
  catch (e: any) { if (e.code !== "EPIPE" && e.code !== "EIO") throw e; return false; }
};

export interface RunInkTUIOptions {
  registry: ToolRegistry;
  providers: ProviderRegistry;
  sessions: SessionStore;
  config: DirghaConfig;
  cwd: string;
  systemPrompt?: string;
  initialMessages?: Message[];
  /** Slash command list forwarded to the help overlay. */
  slashCommands?: HelpSlashCommand[];
  /** Model catalogue forwarded to the model picker. */
  models?: ModelEntry[];
  /** Ledger context string, or a promise that resolves to one.
   *  When a promise is passed, runInkTUI resolves it before rendering
   *  the first frame so the system prompt always includes ledger context. */
  ledgerContext?: string | Promise<string | undefined>;
  /** Mutable ref — App writes the active session here so runInkTUI can flush on exit. */
  sessionHandle?: { session: Session | null };
}

export async function runInkTUI(opts: RunInkTUIOptions): Promise<void> {
  const events = createEventStream();
  const slashRegistry = createDefaultSlashRegistry();
  await registerBuiltinSlashCommands(slashRegistry);

  const useAltBuffer = opts.config.alternateBuffer !== false;
  const inputConfig = resolveInputConfig(opts.config.input);
  const mouseEnabled = inputConfig.mouse.enabled;
  const bracketedPasteEnabled = inputConfig.bracketedPaste;

  if (useAltBuffer) {
    process.stdout.write("\x1b[?1049h");
  }
  if (process.stdout.isTTY) {
    if (bracketedPasteEnabled) {
      process.stdout.write(BRACKETED_PASTE_ENABLE);
    }
    if (mouseEnabled) {
      process.stdout.write(mouseEnableSequence(inputConfig.mouse));
    }
  }

  // Emit the brand logo to stdout BEFORE Ink mounts. Keeping the logo
  // out of Ink's render tree avoids the re-emission flicker users hit
  // when transcripts overflow the viewport: Ink's onRender prepends
  // `fullStaticOutput` (which would include the logo if it lived in
  // `<Static>`) on every overflow redraw — see
  // node_modules/ink/build/ink.js:118-125. The logo now sits in
  // terminal scrollback (or alt buffer scrollback) and Ink never
  // touches it.
  if (process.stdout.isTTY) {
    const cols = process.stdout.columns ?? 80;
    process.stdout.write(renderLogoString(opts.config.theme, VERSION, cols));
    // OSC 0: set both window title and icon name. Updated to include
    // the session title once the model emits one (see App.tsx).
    process.stdout.write("\x1b]0;Dirgha\x07");
  }

  const restore = (): void => {
    if (process.stdout.isTTY) {
      if (mouseEnabled) {
        process.stdout.write(mouseDisableSequence(inputConfig.mouse));
      }
      if (bracketedPasteEnabled) {
        process.stdout.write(BRACKETED_PASTE_DISABLE);
      }
    }
    if (useAltBuffer) {
      process.stdout.write("\x1b[?1049l");
    }
  };

  const sessionHandle: { session: Session | null } = { session: null };

  // Register alt-buffer restore + session flush on the synchronous `exit`
  // event so the terminal is always left in a usable state regardless of
  // how the process terminates (SIGINT via main.ts's mcpShutdownOnSignal,
  // SIGTERM, uncaught exception, or normal exit). Writing the escape
  // sequence twice is harmless — `restore()` is idempotent.
  //
  // We do NOT register our own SIGINT/SIGTERM `process.once` handlers here:
  // main.ts already owns signal dispatch. Registering a second `once` for
  // the same signal would cause the second handler to fire on the *next*
  // signal (after the first listener was consumed), producing confusing
  // double-exit behaviour. The `exit` listener below is sufficient.
  const onProcessExit = (): void => {
    restore();
    const s = sessionHandle.session;
    if (s) {
      try {
        s.close();
      } catch {
        /* best-effort */
      }
    }
  };
  process.on("exit", onProcessExit);

  // Resolve ledger context promise (if any) before mounting Ink. The
  // ledger string is needed by initialHistory() inside App.tsx for the
  // system prompt composition; passing the resolved value here avoids
  // a race between the React mount effect and the I/O read.
  const resolvedLedgerContext = opts.ledgerContext instanceof Promise
    ? await opts.ledgerContext
    : opts.ledgerContext;

  // Debounce resize events so phone rotation doesn't trigger immediate full
  // repaints. The shim is installed just before render() and restored in the
  // finally block below.
  const _origEmit = process.stdout.emit.bind(process.stdout);
  let _resizeDebounce: ReturnType<typeof setTimeout> | null = null;
  (process.stdout as any).emit = (event: string, ...args: unknown[]) => {
    if (event === "resize") {
      if (_resizeDebounce) clearTimeout(_resizeDebounce);
      _resizeDebounce = setTimeout(() => {
        _resizeDebounce = null;
        _origEmit("resize", ...args);
      }, minFlushMs());
      return true;
    }
    return _origEmit(event, ...args);
  };

  const element = React.createElement(App, {
    events,
    registry: opts.registry,
    providers: opts.providers,
    sessions: opts.sessions,
    config: opts.config,
    cwd: opts.cwd,
    slashRegistry,
    sessionHandle,
    ...(opts.systemPrompt !== undefined
      ? { systemPrompt: opts.systemPrompt }
      : {}),
    ...(opts.slashCommands !== undefined
      ? { slashCommands: opts.slashCommands }
      : {}),
    ...(opts.models !== undefined ? { models: opts.models } : {}),
    ...(resolvedLedgerContext !== undefined
      ? { ledgerContext: resolvedLedgerContext }
      : {}),
  });
  const instance = render(element, {
    exitOnCtrlC: false,
  });
  try {
    await instance.waitUntilExit();
  } finally {
    events.close();
    // Remove the exit listener — normal teardown through waitUntilExit
    // handles cleanup here; we don't need the safety-net to fire too.
    process.removeListener("exit", onProcessExit);
    // Restore the original stdout.emit (undo resize debounce shim).
    if (_resizeDebounce) clearTimeout(_resizeDebounce);
    process.stdout.emit = _origEmit;
    restore();
  }
}
