/**
 * Inline tool-approval prompt — Ink-native.
 *
 * Replaces the legacy `createTuiApprovalBus` (in `tui/approval.ts`),
 * which wrote the approval question directly to `process.stdout` and
 * read `process.stdin` raw. That approach worked OK on Linux but on
 * Windows the raw-mode handoff between Ink and the approval reader
 * hung — and on every platform the prompt was invisible because Ink's
 * differential renderer overdrew it on the next frame.
 *
 * This component renders inside the React tree like `ModelSwitchPrompt`,
 * so it participates in normal Ink layout. Keys are read via `useInput`
 * (no raw-mode contention) and the answer is reported via `onResolve`.
 *
 * Keys: y = approve once, a = approve for this session, n = deny once,
 * d = deny all. Enter and Escape default to deny (never approve).
 *
 * Record mode (`approvalMode: 'record'`): the prompt is backed by a
 * persisted canonical approval record, so a local keypress can never
 * approve it. Only n (deny once), d (deny all), Enter and Escape are
 * honoured; y/a are ignored while the durable wait continues. The record
 * is approved (with verified quorum, when configured) from approver
 * sessions, not from this terminal.
 */

import * as React from 'react';
import { Box, Text, useInput } from 'ink';
import { useTheme } from '../theme-context.js';
import type { ApprovalDecision } from '../../../kernel/types.js';

export type { ApprovalDecision };

export interface ApprovalRequest {
  id: string;
  tool: string;
  summary: string;
  diff?: string;
  /** Exact tool input, bound by the approval record digest. */
  input?: unknown;
  /** Calling turn's abort signal, forwarded to the approval wait. */
  signal?: AbortSignal;
  /** Canonical approval record id (record mode). */
  approvalId?: string;
  /** Set when the prompt is backed by a persisted approval record. */
  approvalMode?: 'record';
  /** Quorum progress at prompt time (record mode, when a quorum is set). */
  quorum?: { required: number; met: number; approvers: string[] };
}

export interface ApprovalPromptProps {
  request: ApprovalRequest;
  onResolve: (decision: ApprovalDecision) => void;
}

function ApprovalPromptInner(props: ApprovalPromptProps): React.JSX.Element {
  const palette = useTheme();
  const { request, onResolve } = props;
  const recordMode = request.approvalMode === 'record';

  useInput((ch, key) => {
    // Ink reports Ctrl+Y with ch === 'y'. Modified keys must never become an
    // unmodified destructive approval decision; global controls are handled
    // only by the focused input in App/InputBox.
    if (key.ctrl || key.meta) return;
    if (recordMode) {
      if (ch === 'n' || ch === 'N') { onResolve('deny_once'); return; }
      if (ch === 'd' || ch === 'D') { onResolve('deny_always'); return; }
      if (key.return || ch === '\n' || key.escape) { onResolve('deny'); return; }
      // y/a never approve a persisted record from this terminal.
      return;
    }
    if (ch === 'y' || ch === 'Y') { onResolve('approve_once'); return; }
    if (ch === 'a' || ch === 'A') { onResolve('approve_session'); return; }
    if (ch === 'n' || ch === 'N') { onResolve('deny_once'); return; }
    if (ch === 'd' || ch === 'D') { onResolve('deny_always'); return; }
    if (key.return || ch === '\n' || key.escape) { onResolve('deny'); return; }
  }, { isActive: true });

  const diffLines = request.diff?.split('\n') ?? [];
  const previewLines = diffLines.slice(0, 12);
  const truncated = diffLines.length > 12;

  return (
    <Box marginY={1} paddingX={1} borderStyle="round" borderColor={palette.status.warning} flexDirection="column">
      <Box>
        <Text color={palette.status.warning} bold>⚠ </Text>
        <Text color={palette.text.primary}>
          {' '}Approve <Text bold>{request.tool}</Text>?
        </Text>
      </Box>
      {request.summary && (
        <Box paddingLeft={2}>
          <Text color={palette.text.secondary}>{request.summary}</Text>
        </Box>
      )}
      {recordMode && (
        <Box flexDirection="column" paddingLeft={2} marginTop={1}>
          {request.approvalId && (
            <Text color={palette.text.secondary}>
              Approval record: <Text bold>{request.approvalId}</Text>
            </Text>
          )}
          {request.quorum ? (
            <Text color={palette.text.secondary}>
              Quorum approval: {request.quorum.required} signed approver
              {request.quorum.required === 1 ? '' : 's'} required
              {` (${request.quorum.met} collected${request.quorum.met >= request.quorum.required ? ', quorum met' : ''})`}
              {request.quorum.approvers.length > 0
                ? ` — ${request.quorum.approvers.join(', ')}`
                : ''}
              . Progress refreshes as approvers vote. Votes are cast from approver sessions:
              {' '}dirgha approvals approve {request.approvalId ?? '<id>'} --ticket=…
            </Text>
          ) : (
            <Text color={palette.text.secondary}>
              Waiting for the approval center to decide this record. This terminal
              cannot approve it.
            </Text>
          )}
        </Box>
      )}
      {previewLines.length > 0 && (
        <Box flexDirection="column" paddingLeft={2} marginTop={1}>
          {previewLines.map((line, i) => (
            <Text key={i} color={
              line.startsWith('+') ? palette.status.success
              : line.startsWith('-') ? palette.status.error
              : palette.text.secondary
            }>{line}</Text>
          ))}
          {truncated && (
            <Text color={palette.text.secondary} dimColor>
              ⎿ ({diffLines.length - 12} more lines hidden)
            </Text>
          )}
        </Box>
      )}
      <Box marginTop={1}>
        {recordMode ? (
          <Text color={palette.text.secondary}>
            {' '}[<Text bold color={palette.status.error}>n</Text>]o (default)
            {'  '}[<Text bold color={palette.status.error}>d</Text>]eny all
            {'  '}approval is granted by verified approvers, never here
          </Text>
        ) : (
          <Text color={palette.text.secondary}>
            {' '}[<Text bold color={palette.status.success}>y</Text>]es once
            {'  '}[<Text bold color={palette.text.accent}>a</Text>]lways for this session
            {'  '}[<Text bold color={palette.status.error}>n</Text>]o (default)
            {'  '}[<Text bold color={palette.status.error}>d</Text>]eny all
          </Text>
        )}
      </Box>
    </Box>
  );
}
export const ApprovalPrompt = React.memo(ApprovalPromptInner);
