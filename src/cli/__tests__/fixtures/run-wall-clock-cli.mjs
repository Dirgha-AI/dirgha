// Source-level offline CLI harness. This is intentionally not a packed-binary test.
import { readFileSync, appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { registerHooks } from "node:module";
import ts from "typescript";

const log = (line) => {
  if (process.env.RUN_STOP_MARKERS) appendFileSync(process.env.RUN_STOP_MARKERS, `${line}\n`);
};
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (/^\.{1,2}\/.*\.js$/.test(specifier)) {
      try { return nextResolve(specifier, context); } catch {
        return nextResolve(`${specifier.slice(0, -3)}.ts`, context);
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("file:") && url.endsWith(".ts")) {
      // Use the repository compiler so type-only imports are erased, too.
      const source = ts.transpileModule(readFileSync(fileURLToPath(url), "utf8"), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      }).outputText;
      return { format: "module", source, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});
try {
  const { MockProvider } = await import("../../../__tests__/fixtures/mock-provider.ts");
  const { runSubcommand } = await import("../../../cli/subcommands/run.ts");
  for (const event of ["SIGINT", "SIGTERM"]) {
    process.once(event, () => log(`root-${event}`));
  }
  const provider = new MockProvider([{
    type: "tool_use", name: "shell",
    input: process.env.RUN_STOP_SHELL_EVENTS
      ? { command: `${JSON.stringify(process.execPath)} ${JSON.stringify(new URL("run-wall-clock-shell.cjs", import.meta.url).pathname)} ${JSON.stringify(process.env.RUN_STOP_SHELL_EVENTS)}`, timeoutMs: 30000 }
      : { command: "printf started; sleep 30; printf finished" },
  }]);
  const code = await runSubcommand.run(process.argv.slice(2), {
    cwd: process.cwd(), env: process.env,
    providerFactory: () => provider,
    stdout: { isTTY: false, write: (chunk) => process.stdout.write(chunk) },
    stderr: { isTTY: false, write: (chunk) => process.stderr.write(chunk) },
  });
  log("run settled");
  process.exitCode = code;
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
