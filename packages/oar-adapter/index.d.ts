export { claudeRuntime } from './.generated/oar/dist/runtimes/claude/index.js';
export { codexRuntime } from './.generated/oar/dist/runtimes/codex/index.js';
export { grokRuntime } from './.generated/oar/dist/runtimes/grok/index.js';
export { kimiRuntime } from './.generated/oar/dist/runtimes/kimi/index.js';
export { opencodeRuntime } from './.generated/oar/dist/runtimes/opencode/index.js';
export { antigravityRuntime } from './.generated/oar/dist/runtimes/antigravity/index.js';
export { codebuddyRuntime } from './.generated/oar/dist/runtimes/codebuddy/index.js';
export { devinRuntime } from './.generated/oar/dist/runtimes/devin/index.js';
export { factoryRuntime } from './.generated/oar/dist/runtimes/factory/index.js';
export { qwenRuntime } from './.generated/oar/dist/runtimes/qwen/index.js';
export { qoderRuntime } from './.generated/oar/dist/runtimes/qoder/index.js';
export { awaitIdle, classifyTool, initialTaskState, reduceTaskState, userQuestionOf } from './.generated/oar/dist/observe/index.js';
export { executableInstallation } from './.generated/oar/dist/shared/installation.js';
export { recoverOwnedProcess } from './.generated/oar/dist/shared/executable/process-recovery.js';
// What a harness's process started, and ending exactly that: for Antigravity, which has no way to stop one background command (providers/drivers/antigravity-commands.mjs).
export { descendantsOf, signalEntries } from './.generated/oar/dist/shared/executable/process-tree.js';
export { observeProcessTableWithin } from './.generated/oar/dist/shared/executable/process-table-budget.js';
// Tools the host serves to a session over MCP (http on 127.0.0.1 with a bearer token): the plugin's replacements of Claude's own cron tools (providers/cron-tools.mjs).
export { serveMcpTools } from './.generated/oar/dist/mcp/serve-tools.js';
