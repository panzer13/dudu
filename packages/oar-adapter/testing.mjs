// Test-only access to the same prepared kernel and private helpers as production.
// Keep deep imports here so an upstream upgrade has one compatibility boundary.
export { scriptedRuntime } from './.generated/oar/dist/testing/index.js';
export { foldCodexNotification, initialCodexProjection } from './.generated/oar/dist/runtimes/codex/projection.js';
export { codexThreadOpen } from './.generated/oar/dist/runtimes/codex/open.js';
export { codexLegacyTaskViews } from './.generated/oar/dist/runtimes/codex/tasks.js';
export { spawnLineProcess } from './.generated/oar/dist/shared/executable/process.js';
export { trackPendingCleanup } from './.generated/oar/dist/shared/executable/ownership.js';
export { killEntries, readProcessTable } from './.generated/oar/dist/shared/executable/process-tree.js';
export { rememberOwnedProcess, recoveryDecision } from './.generated/oar/dist/shared/executable/process-recovery.js';
export { createSessionKernel } from './.generated/oar/dist/shared/session-kernel.js';
export { claudeCompaction } from './.generated/oar/dist/runtimes/claude/compaction.js';
export { claudeProjectionProfile, initialClaudeProjection } from './.generated/oar/dist/runtimes/claude/projection.js';
export { streamJsonSession } from './.generated/oar/dist/shared/stream-json/session.js';
export { withSessionCredentials } from './.generated/oar/dist/shared/session-credentials.js';
