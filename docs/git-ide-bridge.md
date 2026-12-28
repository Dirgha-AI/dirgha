# Git and IDE bridge

<!-- evidence: src/gateway/__tests__/auth.test.ts -->

Library helpers for isolated task worktrees, commit/PR drafting, gateway
authentication, and the Agent Client Protocol (ACP) IDE bridge. All of them
are dependency-injected where an external process would run, so they can be
exercised offline.

## Task worktrees — `src/git/worktrees.ts`

One task branch maps to exactly one checkout under
`<repo-root>/.dirgha/worktrees/<slug>` (override with `worktreeBase`).

```ts
import { createTaskWorktree, listTaskWorktrees, removeTaskWorktree } from './git/index.js';

const handle = await createTaskWorktree({ repoRoot, branch: 'task/fix-parser' });
// handle.path, handle.branch, handle.baseCommit
await removeTaskWorktree(handle, { force: true });
```

Guarantees:

- **Distinct directories.** Each branch gets its own path; a path is never
  silently reused for a different branch (`WorktreeIsolationError`).
- **No shared mutable state.** Each worktree owns its working tree, index,
  HEAD and untracked files. A dirty sibling never appears in `git status`
  of another checkout, and removing one leaves the others intact.
- **One checkout per branch.** Creating a second worktree for a branch that
  is already checked out is refused.
- `listTaskWorktrees` returns only the task worktrees under the base
  directory, never the primary checkout.
- Worktrees are auto-removed on process exit; pass `keepOnExit: true` when a
  branch should survive for review.

## Commit helper — `src/git/commit.ts`

```ts
const summary = await summarizeStagedChanges(runner, cwd);
const message = draftCommitMessage({
  summary,
  identity: { name: 'A. Author', email: 'author@example.com' },
  subject: 'tighten parser bounds',
  scope: 'parser',
});
const { commitSha } = await commitStaged(runner, cwd, message);
```

`summarizeStagedChanges` reads `git diff --cached` only (never the working
tree). `draftCommitMessage` renders a conventional-commit subject, a body
derived from the staged file list and line counts, and a
`Signed-off-by: Name <email>` trailer. `commitStaged` passes the message as a
single argv element; it does not add `-s` because the trailer is already
rendered.

## Pull-request helper — `src/git/pr.ts`

```ts
const draft = await draftPullRequest({ cwd, base: 'main' });
// draft.title, draft.body, draft.commits, draft.diffstat, draft.command
const result = await submitPullRequest(draft, ghRunner, { cwd }); // dry run
```

`draftPullRequest` reads the branch's commits (`base..head`) and diffstat
(`base...head`) with git. `submitPullRequest` is a **dry run by default**:
it returns the draft without calling the forge. Pass `dryRun: false` to hand
`draft.command` to the injected `gh` runner.

## Gateway authentication — `src/gateway/auth.ts`

- A non-loopback bind is refused unless a token is configured
  (`DIRGHA_GATEWAY_TOKEN`, `DIRGHA_GATEWAY_KEY`, or `authToken`), while
  loopback binds stay open by default.
- Presented `Authorization: Bearer …` and `x-api-key` values are compared to
  the expected token in constant time (`timingSafeEqual`, length-checked).
- The token is never logged; startup output names the bind address only.
- When a token is configured every request, including `/health`, must
  present it.

## ACP bridge — `src/acp/bridge.ts`

Newline-delimited JSON-RPC 2.0 over an injected transport:

```ts
const bridge = new AcpBridge({
  transport: { input, output },
  agentInfo: { name: 'dirgha', version },
  promptHandler: async ({ sessionId, prompt, signal, sendUpdate }) => {
    sendUpdate({ kind: 'agent_message_chunk', content: { type: 'text', text: '…' } });
    return { stopReason: 'end_turn', lastMessage: '…' };
  },
});
bridge.start();
await bridge.closed;
```

Methods: `initialize` (protocol version, agent info, capabilities),
`session/new`, `session/prompt` (streams `session/update` notifications,
then returns `{ stopReason, lastMessage }`), `session/cancel`, and
`shutdown`.

- **Bounded.** Every prompt request has a deadline (`requestTimeoutMs`,
  default 30 s); an overrun answers `-32001` and aborts the handler.
- **Bounded input.** A single JSON-RPC line over `maxMessageBytes`
  (default 1 MiB) is rejected with `-32700`.
- **Graceful disconnect.** Ending the input stream aborts in-flight prompts
  through their `AbortSignal`, detaches listeners, and resolves
  `bridge.closed`. Unknown methods answer `-32601`; malformed JSON answers
  `-32700`.

## Verification

```bash
npx vitest run src/git/__tests__ src/acp/__tests__ src/gateway/__tests__/auth.test.ts
npx tsc --noEmit -p tsconfig.json
```
