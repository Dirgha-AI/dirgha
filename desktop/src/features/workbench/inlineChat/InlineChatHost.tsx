/**
 * The editor-side host for inline chat: binds the configurable chord on the
 * editor wrapper, captures the editor context once, and renders the popover.
 *
 * The editor is a surface, not a dependency: this file reads a document,
 * a selection and a cursor and applies one edit on accept. The Monaco
 * surface lives with the workbench; tests use a plain textarea surface and
 * a fake adapter, so the whole keyboard flow runs without a real editor or
 * a model.
 */

import {
  useCallback,
  useRef,
  type KeyboardEvent,
  type ReactNode,
} from "react";

import { modKey } from "../../../platform/modKey";
import {
  formatInlineChatKeybinding,
  matchesInlineChatKeybinding,
  useInlineChatKeybinding,
  type InlineChatKeybinding,
} from "./keybinding";
import type { InlineEditAdapter, InlineSelection } from "./inlineEdit";
import { InlineChatPopover } from "./InlineChatPopover";
import { useElementWidth } from "./useElementWidth";
import { useInlineChat } from "./useInlineChat";
import styles from "./InlineChat.module.css";

export interface InlineChatSurface {
  readDocument(): string;
  /** The selection, or null when only the cursor is set. */
  readSelection(): InlineSelection | null;
  readCursor(): number;
  /** Where the selection/cursor sits, in host coordinates, when known. */
  readAnchor?(): { top: number; left: number } | null;
  applyEdit(edit: { range: InlineSelection; text: string }): void;
  focus(): void;
}

export interface InlineChatHostProps {
  surface: InlineChatSurface;
  /** Null when no model path is available; the popover says so honestly. */
  adapter: InlineEditAdapter | null;
  filePath: string;
  language: string;
  /** Overrides the stored preference (tests, embeds). */
  keybinding?: InlineChatKeybinding;
  /** True while the editor is read-only: the chord is left to the palette. */
  disabled?: boolean;
  /** Width of the host pane when the caller already knows it. */
  availableWidth?: number;
  children: ReactNode;
}

export function InlineChatHost({
  surface,
  adapter,
  filePath,
  language,
  keybinding,
  disabled = false,
  availableWidth,
  children,
}: InlineChatHostProps) {
  const wrapperRef = useRef<HTMLDivElement>(null);
  const measured = useElementWidth(wrapperRef);
  const width = availableWidth ?? measured;
  const stored = useInlineChatKeybinding();
  const binding = keybinding ?? stored.binding;

  const onAccept = useCallback(
    (result: { range: InlineSelection; text: string; document: string }) => {
      // The document must still be the one the proposal was prepared against:
      // offsets from a stale snapshot would land in the wrong place.
      if (surface.readDocument() !== result.document) return;
      surface.applyEdit({ range: result.range, text: result.text });
      surface.focus();
    },
    [surface],
  );

  const chat = useInlineChat({ adapter, onAccept });

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (disabled || event.nativeEvent.isComposing || chat.open) return;
    if (!matchesInlineChatKeybinding(event.nativeEvent, binding)) return;
    // The editor owns this chord: the window-level command palette must not
    // also toggle behind the popover.
    event.preventDefault();
    event.stopPropagation();
    chat.openChat({
      document: surface.readDocument(),
      selection: surface.readSelection(),
      cursor: surface.readCursor(),
      filePath,
      language,
      anchor: surface.readAnchor?.() ?? null,
    });
  };

  return (
    <div
      ref={wrapperRef}
      className={styles.host}
      onKeyDownCapture={onKeyDown}
      data-inline-chat-host=""
    >
      {children}
      {chat.open ? (
        <InlineChatPopover
          state={chat}
          controller={chat}
          anchorRef={wrapperRef}
          width={width}
          filePath={filePath}
          keybindingLabel={formatInlineChatKeybinding(binding, modKey())}
        />
      ) : null}
    </div>
  );
}
