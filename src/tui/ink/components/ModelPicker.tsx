/**
 * Modal overlay for picking a model.
 *
 * Type-to-filter: every printable key extends the query and the list filters
 * live with ranked fuzzy matching (exact > prefix > substring > subsequence)
 * over model id, provider and display label. Arrow keys / j-k move the
 * cursor, Enter selects, Esc clears the query then cancels, Backspace edits,
 * Ctrl-U clears, Tab completes the highlighted id. The default and recently
 * used models are marked (★ / ↺) and sorted first when the query is empty.
 * Each row shows the provider, the in/out price per million tokens and a
 * `free` tag. The list scrolls when it is longer than the terminal.
 *
 * Key handling and ranking live in `src/cli/model-picker-state.ts` and
 * `src/intelligence/model-search.ts`, shared with the plain readline picker.
 */

import * as React from "react";
import { Box, Text, useInput, useStdout } from "ink";
import { useTheme } from "../theme-context.js";
import { formatModelPrice, type ModelChoice } from "../../../intelligence/model-search.js";
import {
  ModelPickerController,
  pickerInputFromInk,
} from "../../../cli/model-picker-state.js";

export interface ModelEntry {
  id: string;
  provider: string;
  tier?: "free" | "basic" | "pro" | "premium";
  label?: string;
  inputPerM?: number;
  outputPerM?: number;
  free?: boolean;
}

export interface ModelPickerProps {
  models: ModelEntry[];
  current: string;
  onPick: (id: string) => void;
  onCancel: () => void;
  /** Optional ordered list of provider-name substrings to pin to the top. */
  pinnedFamilies?: string[];
  /** Configured default model — marked ★ and sorted first when the query is empty. */
  defaultModel?: string;
  /** Favourite model ids, starred by `dirgha models favourite <id>` — sorted after the default, before recent. */
  favouriteModels?: string[];
  /** Recently used model ids, most recent first — marked ↺ and sorted after the default. */
  recentModels?: string[];
}

const DEFAULT_PINNED_FAMILIES = [
  "kimi",
  "deepseek",
  "minimax",
  "gemini",
  "qwen",
  "ring",
  "inclusionai",
  "claude",
  "openai",
];

function pinnedIndex(provider: string, pinned: string[]): number {
  const lc = provider.toLowerCase();
  for (let i = 0; i < pinned.length; i++) {
    if (lc.includes(pinned[i]!)) return i;
  }
  return pinned.length;
}

function sortByPinnedFamilies(
  models: ModelEntry[],
  pinned: string[],
): ModelEntry[] {
  return [...models].sort((a, b) => {
    const ai = pinnedIndex(a.provider, pinned);
    const bi = pinnedIndex(b.provider, pinned);
    if (ai !== bi) return ai - bi;
    return a.id.localeCompare(b.id);
  });
}

function toChoice(m: ModelEntry): ModelChoice {
  const inputPerM = m.inputPerM ?? 0;
  const outputPerM = m.outputPerM ?? 0;
  const free =
    m.free ??
    (m.inputPerM !== undefined && m.outputPerM !== undefined
      ? inputPerM === 0 && outputPerM === 0
      : m.tier === "free");
  return {
    id: m.id,
    provider: m.provider,
    label: m.label,
    inputPerM,
    outputPerM,
    free,
  };
}

function truncate(text: string, width: number): string {
  if (width <= 0) return "";
  if (text.length <= width) return text;
  if (width === 1) return "…";
  return `${text.slice(0, width - 1)}…`;
}

function padEnd(text: string, width: number): string {
  return text.length >= width ? text : text + " ".repeat(width - text.length);
}

function ModelPickerInner(props: ModelPickerProps): React.JSX.Element {
  const { stdout } = useStdout();
  const palette = useTheme();
  const cols = stdout?.columns ?? 80;
  const rows = stdout?.rows ?? 24;
  const width = Math.max(40, cols - 4);
  const innerWidth = Math.max(32, width - 4);
  const idWidth = Math.max(10, innerWidth - 36);
  const pageSize = Math.max(4, Math.min(rows - 16, 12));

  const pinned = props.pinnedFamilies ?? DEFAULT_PINNED_FAMILIES;
  const choices = React.useMemo(
    () => sortByPinnedFamilies(props.models, pinned).map(toChoice),
    [props.models, pinned],
  );
  const controller = React.useMemo(
    () =>
      new ModelPickerController(choices, {
        defaultModel: props.defaultModel,
        favouriteModels: props.favouriteModels,
        recentModels: props.recentModels,
        pageSize,
      }),
    [choices, props.defaultModel, props.favouriteModels, props.recentModels],
  );
  const [, bump] = React.useReducer((n: number) => n + 1, 0);
  React.useEffect(() => {
    controller.setPageSize(pageSize);
    bump();
  }, [controller, pageSize]);

  useInput(
    (ch, key) => {
      if (controller.state.done) return;
      const state = controller.handle(
        pickerInputFromInk(ch, key as unknown as Record<string, unknown>),
      );
      if (state.done) {
        if (state.cancelled) {
          props.onCancel();
        } else if (state.selectedId) {
          props.onPick(state.selectedId);
        }
        return;
      }
      bump();
    },
    { isActive: true },
  );

  const state = controller.state;
  const visible = controller.visibleRows;
  const selected = controller.selected;
  const total = state.rows.length;
  const start = state.scrollOffset;
  const end = Math.min(total, start + state.pageSize);
  const rangeLabel =
    total === 0
      ? state.query.trim().length > 0
        ? "no matches"
        : "0 models"
      : total <= state.pageSize
        ? `${total} model${total === 1 ? "" : "s"}`
        : `${start + 1}-${end} of ${total}`;

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={palette.text.accent}
      paddingX={1}
      width={width}
    >
      <Box justifyContent="space-between">
        <Text color={palette.text.accent} bold>
          Select model
        </Text>
        <Text color={palette.text.secondary} dimColor>
          {rangeLabel}
        </Text>
      </Box>

      <Box justifyContent="space-between">
        <Text>
          <Text color={palette.text.accent}>❯ </Text>
          <Text color={palette.text.primary}>{state.query}</Text>
          <Text color={palette.text.accent}>▏</Text>
        </Text>
        <Text color={palette.text.secondary} dimColor>
          {state.query.trim().length > 0
            ? `${total} match${total === 1 ? "" : "es"}`
            : "★ default  ↺ recent  ● current"}
        </Text>
      </Box>

      <Box flexDirection="column" marginTop={0}>
        {total === 0 ? (
          <Text color={palette.status.warning}>
            {truncate(
              state.query.trim().length > 0
                ? `No models match "${state.query}".`
                : "No models available.",
              innerWidth,
            )}
          </Text>
        ) : (
          visible.map((match, i) => {
            const absoluteIndex = start + i;
            const isCursor = absoluteIndex === state.cursor;
            const isCurrent = match.model.id === props.current;
            const m = match.model;
            const lead = isCursor ? "▸" : isCurrent ? "●" : " ";
            const leadColor = isCursor
              ? palette.text.accent
              : isCurrent
                ? palette.status.success
                : palette.text.secondary;
            const badge =
              `${match.isDefault ? "★" : " "}${match.isRecent ? "↺" : " "}`;
            const badgeColor = match.isDefault
              ? palette.status.warning
              : palette.text.accent;
            const price = m.free
              ? "$0/$0"
              : m.inputPerM === 0 && m.outputPerM === 0
                ? "—"
                : formatModelPrice(m.inputPerM, m.outputPerM);
            const entry = props.models.find((e) => e.id === m.id);
            const priceLabel =
              entry && entry.inputPerM === undefined
                ? entry.tier === "free"
                  ? "$0/$0"
                  : (entry.tier ?? "—")
                : price;
            const titleColor = isCursor
              ? palette.text.primary
              : isCurrent
                ? palette.text.accent
                : palette.text.secondary;
            return (
              <Text key={m.id} wrap="truncate-end">
                <Text color={leadColor}>{lead}</Text>{" "}
                <Text color={badgeColor}>{badge}</Text>{" "}
                <Text color={titleColor} bold={isCursor}>
                  {padEnd(truncate(m.id, idWidth), idWidth)}
                </Text>{" "}
                <Text color={palette.text.secondary} dimColor>
                  {padEnd(truncate(m.provider, 10), 10)}
                </Text>{" "}
                <Text color={palette.text.secondary} dimColor>
                  {padEnd(priceLabel, 14)}
                </Text>{" "}
                <Text color={palette.status.success}>
                  {m.free ? "free" : "    "}
                </Text>
              </Text>
            );
          })
        )}
      </Box>

      <Box
        borderStyle="single"
        borderTop
        borderBottom={false}
        borderLeft={false}
        borderRight={false}
        borderColor={palette.border.default}
        flexDirection="column"
      >
        <Box>
          <Text color={palette.text.secondary} dimColor>
            →{" "}
          </Text>
          <Text color={palette.text.accent}>
            {selected?.model.id ?? props.current}
          </Text>
        </Box>
        <Box justifyContent="space-between">
          <Text color={palette.text.secondary} dimColor>
            <Text bold color={palette.text.primary}>
              ↑↓/j k
            </Text>{" "}
            move{"   "}
            <Text bold color={palette.text.primary}>
              type
            </Text>{" "}
            filter{"   "}
            <Text bold color={palette.text.primary}>
              enter
            </Text>{" "}
            pick{"   "}
            <Text bold color={palette.text.primary}>
              tab
            </Text>{" "}
            complete
          </Text>
          <Text color={palette.text.secondary} dimColor>
            <Text bold color={palette.text.primary}>
              ^U
            </Text>{" "}
            clear{"   "}
            <Text bold color={palette.text.primary}>
              esc
            </Text>{" "}
            {state.query ? "clear" : "cancel"}
          </Text>
        </Box>
      </Box>
    </Box>
  );
}
export const ModelPicker = React.memo(ModelPickerInner);
