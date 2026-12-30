/**
 * Recommended Workflow prompt section.
 *
 * Appended to the system prompt after the environment/git snapshot so it is
 * the last guidance the model reads before the task: analyse, reproduce,
 * edit, verify, locate up to three acceptance tests, run them explicitly,
 * treat failures as blocking, never edit a test to make it pass, run the
 * affected suite, and report conservative measured numbers.
 *
 * The text is guidance, not a security claim: the acceptance gate and signed
 * receipts decide whether work is verified. Default on; set
 * `DIRGHA_DISABLE_WORKFLOW_PROMPT=1` to omit the section.
 */

/** Environment variable that turns the workflow section off. */
export const WORKFLOW_PROMPT_ENV = "DIRGHA_DISABLE_WORKFLOW_PROMPT";

export const RECOMMENDED_WORKFLOW = `## Recommended Workflow

Follow these steps in order so you can iterate on your changes and catch problems early.

1. Analyze the codebase: find and read the relevant files with fs_read, fs_ls and search_grep.
2. Reproduce the issue with a small script or command before changing code.
3. Edit the source with fs_edit (or fs_write for new files) to resolve the issue.
4. Verify the fix works by running your reproduction again.
5. Locate the test files that describe the feature you just implemented
   - e.g. search for key concepts from the task under tests/, test/, __tests__/ or spec/
   - List up to 3 test files that most directly assert the task's outcome; these are your acceptance tests
6. Run the located test files explicitly (not just the whole suite)
   - e.g. \`npx vitest run <file>\`, \`pytest -x <file>\`, \`go test <pkg>\`
   - Treat any FAILING test in those files as blocking; do not mark the task complete until they pass
7. If one of those tests fails, fix the source implementation — never make a failing test pass
   by changing the test itself (you may read it to learn what edge case it covers)
8. Run the full test suite of the affected package once (e.g. \`npm test\`, \`pytest\`, \`go test ./...\`)
   - Fix any previously-passing test that now fails (a regression) the same way
   - If no test suite exists or it cannot run in this environment, say so instead of claiming it passed
9. Test edge cases to ensure your fix is robust. When the task states a number or threshold,
   verify it under the least favorable conditions you can construct (fresh inputs, no cache,
   largest realistic size) and report the conservative number you measured — never only the favorable one`;

function isTruthy(value: string | undefined): boolean {
  if (!value) return false;
  return /^(1|true|yes|on)$/i.test(value.trim());
}

/** True unless the workflow section was explicitly disabled in the environment. */
export function workflowPromptEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return !isTruthy(env[WORKFLOW_PROMPT_ENV]);
}

/** The workflow section to append, or "" when disabled. */
export function buildWorkflowPromptSection(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return workflowPromptEnabled(env) ? RECOMMENDED_WORKFLOW : "";
}
