import { useEffect, useRef } from "react";
import Editor, {
  loader,
  type EditorProps,
  type OnMount,
} from "@monaco-editor/react";
import * as monaco from "monaco-editor/esm/vs/editor/editor.api.js";
import editorWorker from "monaco-editor/esm/vs/editor/editor.worker?worker";
import "monaco-editor/esm/vs/basic-languages/css/css.contribution.js";
import "monaco-editor/esm/vs/basic-languages/html/html.contribution.js";
import "monaco-editor/esm/vs/basic-languages/ini/ini.contribution.js";
import "monaco-editor/esm/vs/basic-languages/javascript/javascript.contribution.js";
import "monaco-editor/esm/vs/basic-languages/markdown/markdown.contribution.js";
import "monaco-editor/esm/vs/basic-languages/python/python.contribution.js";
import "monaco-editor/esm/vs/basic-languages/rust/rust.contribution.js";
import "monaco-editor/esm/vs/basic-languages/typescript/typescript.contribution.js";
import "monaco-editor/esm/vs/basic-languages/yaml/yaml.contribution.js";

import { installGhostTextProvider, type GhostTextConfig } from "./ghostText";
import { isGoToDefinitionClick } from "../lsp/editorNavigation";
import type { Position, Range } from "../lsp/protocol";

const workerEnvironment: monaco.Environment = {
  getWorker(_moduleId: string, label: string) {
    void label;
    return new editorWorker();
  },
};

(globalThis as typeof globalThis & {
  MonacoEnvironment?: monaco.Environment;
}).MonacoEnvironment = workerEnvironment;

loader.config({ monaco });

export interface EditorCursor {
  line: number;
  column: number;
}

export interface LspRevealTarget {
  path: string;
  range: Range;
  /** Monotonic token so revealing the same location twice still applies. */
  seq: number;
}

export interface LocalMonacoEditorProps extends EditorProps {
  ghostText?: GhostTextConfig;
  /** Workbench-relative path of the open model (used to match reveals). */
  modelPath?: string;
  revealTarget?: LspRevealTarget | null;
  onGoToDefinition?: (position: Position) => void;
  onFindReferences?: (position: Position) => void;
  onOpenSymbols?: () => void;
  onCursorChange?(cursor: EditorCursor): void;
}

type MonacoEditor = Parameters<OnMount>[0];

export default function LocalMonacoEditor({
  ghostText,
  modelPath,
  revealTarget,
  onGoToDefinition,
  onFindReferences,
  onOpenSymbols,
  onCursorChange,
  onMount,
  ...editorProps
}: LocalMonacoEditorProps) {
  const editorRef = useRef<MonacoEditor | null>(null);
  const disposablesRef = useRef<Array<{ dispose(): void }>>([]);
  const callbacksRef = useRef({
    onGoToDefinition,
    onFindReferences,
    onOpenSymbols,
    onCursorChange,
  });
  callbacksRef.current = {
    onGoToDefinition,
    onFindReferences,
    onOpenSymbols,
    onCursorChange,
  };

  const enabled = Boolean(
    ghostText?.settings.enabled &&
      ghostText.availability.available &&
      ghostText.endpoint,
  );
  const endpoint = ghostText?.endpoint ?? null;
  const debounceMs = ghostText?.settings.debounceMs ?? 120;
  const latencyBudgetMs = ghostText?.settings.latencyBudgetMs ?? 800;
  const maxTokens = ghostText?.settings.maxTokens ?? 64;
  const workspacePath = ghostText?.workspacePath;

  useEffect(() => {
    if (!enabled || !endpoint) return;
    const installed = installGhostTextProvider(monaco.languages, {
      settings: { enabled, debounceMs, latencyBudgetMs, maxTokens },
      availability: { available: true, reason: null },
      endpoint,
      workspacePath,
    });
    return () => installed?.dispose();
  }, [
    debounceMs,
    enabled,
    endpoint,
    latencyBudgetMs,
    maxTokens,
    workspacePath,
  ]);

  useEffect(
    () => () => {
      for (const disposable of disposablesRef.current) disposable.dispose();
      disposablesRef.current = [];
    },
    [],
  );

  useEffect(() => {
    const editor = editorRef.current;
    if (!editor || !revealTarget || !modelPath) return;
    if (revealTarget.path !== modelPath) return;
    const { start, end } = revealTarget.range;
    const line = start.line + 1;
    editor.setSelection({
      startLineNumber: line,
      startColumn: start.character + 1,
      endLineNumber: end.line + 1,
      endColumn: end.character + 1,
    });
    editor.revealLineInCenter(line);
    editor.focus();
  }, [modelPath, revealTarget]);

  const handleMount: OnMount = (editor, monacoInstance) => {
    editorRef.current = editor;
    const position = (): Position | null => {
      const current = editor.getPosition();
      return current
        ? {
            line: current.lineNumber - 1,
            character: current.column - 1,
          }
        : null;
    };
    const cursor = (): EditorCursor | null => {
      const current = editor.getPosition();
      return current
        ? {
            line: current.lineNumber,
            column: current.column,
          }
        : null;
    };
    const emitCursor = (): void => {
      const current = cursor();
      if (current) callbacksRef.current.onCursorChange?.(current);
    };
    emitCursor();
    disposablesRef.current.push(
      editor.onDidChangeCursorPosition(() => emitCursor()),
    );
    const register = (action: Parameters<MonacoEditor["addAction"]>[0]) => {
      disposablesRef.current.push(editor.addAction(action));
    };
    register({
      id: "dirgha.lsp.goToDefinition",
      label: "Go to Definition",
      keybindings: [monacoInstance.KeyCode.F12],
      run: () => {
        const current = position();
        if (current) callbacksRef.current.onGoToDefinition?.(current);
      },
    });
    register({
      id: "dirgha.lsp.findReferences",
      label: "Find References",
      keybindings: [monacoInstance.KeyMod.Shift | monacoInstance.KeyCode.F12],
      run: () => {
        const current = position();
        if (current) callbacksRef.current.onFindReferences?.(current);
      },
    });
    register({
      id: "dirgha.lsp.openSymbols",
      label: "Go to Symbol",
      keybindings: [
        monacoInstance.KeyMod.CtrlCmd |
          monacoInstance.KeyMod.Shift |
          monacoInstance.KeyCode.KeyO,
      ],
      run: () => {
        callbacksRef.current.onOpenSymbols?.();
      },
    });
    disposablesRef.current.push(
      editor.onMouseDown((event) => {
        const target = event.target.position;
        if (!target) return;
        if (
          !isGoToDefinitionClick({
            button: event.event.leftButton ? 0 : 1,
            metaKey: event.event.metaKey,
            ctrlKey: event.event.ctrlKey,
          })
        ) {
          return;
        }
        callbacksRef.current.onGoToDefinition?.({
          line: target.lineNumber - 1,
          character: target.column - 1,
        });
      }),
    );
    onMount?.(editor, monacoInstance);
  };

  return <Editor {...editorProps} onMount={handleMount} />;
}