/**
 * Tools barrel. Exports the registry, the executor factory, and the
 * bundled built-in tools. Consumers typically import
 * `builtInTools` and register additional tools on top.
 */

import type { Tool } from "./registry.js";
import { fsReadTool } from "./fs-read.js";
import { fsWriteTool } from "./fs-write.js";
import { fsEditTool } from "./fs-edit.js";
import { fsLsTool } from "./fs-ls.js";
import { shellTool } from "./shell.js";
import { shellBgTool, shellBgStatusTool, shellBgStopTool } from "./shell-bg.js";
import { searchGrepTool } from "./search-grep.js";
import { searchGlobTool } from "./search-glob.js";
import { gitTool } from "./git.js";
import { browserTool } from "./browser.js";
import { createCheckpointTool } from "./checkpoint.js";
import { createCronTool } from "./cron.js";
import { lspGoToDefinitionTool } from "./lsp-definition.js";
import { lspFindReferencesTool } from "./lsp-references.js";
import { lspHoverTool } from "./lsp-hover.js";
import { lspDocumentSymbolsTool } from "./lsp-symbols.js";
import { lspDiagnosticsTool } from "./lsp-diagnostics.js";
import { lspCodeActionsTool } from "./lsp-code-actions.js";
import { rtkTool } from "./rtk.js";
import { qmdTool } from "./qmd.js";
import { githubTool } from "./github.js";
import { kbSearchTool } from "./kb-search.js";
import { graphNeighborsTool } from "./graph-neighbors.js";
import { graphTraverseTool } from "./graph-traverse.js";
import { transactionalWriteTool } from "./transactional-write.js";
import { dbWorkspaceInfoTool } from "./db-workspace-info.js";
import { hostExecTool } from "./host-exec.js";
import { listMcpResourcesTool, readMcpResourceTool } from "./mcp-resources.js";
import { webFetchTool } from "./webfetch.js";
import { webSearchTool } from "./websearch.js";
import { createAskUserTool } from "./ask-user.js";

import { agentServerTool } from "./agent-server.js";
import { gpuComputeTool } from "./gpu-compute.js";
import { imageGenerateTool, videoGenerateTool, audioGenerateTool, speechToTextTool } from "./studio.js";

export { createMultimodalTool } from "./multimodal.js";
export { hostExecTool } from "./host-exec.js";
export { createAskUserTool } from "./ask-user.js";

export { createCronTool } from "./cron.js";
export { createCheckpointTool } from "./checkpoint.js";
export { createTaskTool } from "./task.js";
import {
  taskCreateTool,
  taskUpdateTool,
  taskListTool,
  taskDeleteTool,
  taskSummaryTool,
} from "./task-manager.js";

export {
  taskCreateTool,
  taskUpdateTool,
  taskListTool,
  taskDeleteTool,
  taskSummaryTool,
} from "./task-manager.js";
const cronTool = createCronTool();
const checkpointTool = createCheckpointTool();
const askUserTool = createAskUserTool();

export * from "./registry.js";
export * from "./permission.js";
export * from "./exec.js";
export * from "./diff.js";

export * from "./lsp-definition.js";
export * from "./lsp-references.js";
export * from "./lsp-hover.js";
export * from "./lsp-symbols.js";
export * from "./lsp-diagnostics.js";
export * from "./lsp-code-actions.js";

export const builtInTools: Tool[] = [
  hostExecTool,
  listMcpResourcesTool,
  readMcpResourceTool,
  webFetchTool,
  webSearchTool,
  fsReadTool,
  fsWriteTool,
  fsEditTool,
  fsLsTool,
  shellTool,
  shellBgTool,
  shellBgStatusTool,
  shellBgStopTool,
  searchGrepTool,
  searchGlobTool,
  gitTool,
  githubTool,
  browserTool,
  checkpointTool,
  cronTool,
  lspGoToDefinitionTool,
  lspFindReferencesTool,
  lspHoverTool,
  lspDocumentSymbolsTool,
  lspDiagnosticsTool,
  lspCodeActionsTool,
  rtkTool,
  qmdTool,
  kbSearchTool,
  graphNeighborsTool,
  graphTraverseTool,
  transactionalWriteTool,
  dbWorkspaceInfoTool,
  agentServerTool,
  gpuComputeTool,
  imageGenerateTool,
  videoGenerateTool,
  audioGenerateTool,
  speechToTextTool,
  taskCreateTool,
  taskUpdateTool,
  taskListTool,
  taskDeleteTool,
  taskSummaryTool,
  askUserTool,
];

export {
  shellBgTool,
  shellBgStatusTool,
  shellBgStopTool,
} from "./shell-bg.js";
export { webFetchTool } from "./webfetch.js";
export { webSearchTool } from "./websearch.js";
export { listMcpResourcesTool, readMcpResourceTool } from "./mcp-resources.js";
export {
  fsReadTool,
  fsWriteTool,
  fsEditTool,
  fsLsTool,
  shellTool,
  searchGrepTool,
  searchGlobTool,
  gitTool,
  githubTool,
  browserTool,
  checkpointTool,
  cronTool,
  lspGoToDefinitionTool,
  lspFindReferencesTool,
  lspHoverTool,
  lspDocumentSymbolsTool,
  lspDiagnosticsTool,
  lspCodeActionsTool,
  rtkTool,
  qmdTool,
  kbSearchTool,
  graphNeighborsTool,
  graphTraverseTool,
  transactionalWriteTool,
  dbWorkspaceInfoTool,
  agentServerTool,
  gpuComputeTool,
  imageGenerateTool,
  videoGenerateTool,
  audioGenerateTool,
  speechToTextTool,
};
