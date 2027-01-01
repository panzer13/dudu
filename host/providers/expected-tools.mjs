import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

// DSH fixes the tools of a step before the model answers, so a mirror tool that is registered only when the harness calls it comes too late: that
// call is stored as `unknown tool`, although the harness ran it and has its result. The names a harness's catalog cannot list (MCP tools, what
// Claude's ToolSearch loads) are therefore registered ahead, from three places: what the session called before (`calledTools`), what a tool
// search has just loaded (`loads` of a tool's spec), and what the harness once called without any of these (`createToolMemory`).

const textOf = (content) => (Array.isArray(content) ? content : []).filter((block) => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('\n');

/** The tools the harness of `route` has called or loaded in a session, from the session's events. Calls of another provider's turns are left out. */
export function calledTools(events, { route, tools = [] }) {
  const loaders = new Map(tools.filter((spec) => spec.loads).map((spec) => [spec.name, spec.loads]));
  const searches = new Map(); // callId -> loads
  const names = new Set();
  for (const event of events ?? []) {
    const message = event?.data?.message;
    if (event?.type === 'assistant/message' && message?.source?.provider === route) {
      for (const block of Array.isArray(message.content) ? message.content : []) {
        if (block?.type !== 'tool-call' || !block.name) continue;
        names.add(block.name);
        if (loaders.has(block.name)) searches.set(block.id, loaders.get(block.name));
      }
    } else if (event?.type === 'tool/result' && searches.has(message?.toolCallId)) {
      if (!message.isError) for (const name of searches.get(message.toolCallId)(textOf(message.content))) names.add(name);
      searches.delete(message.toolCallId);
    }
  }
  return names;
}

const KEPT = 100;

/** Per harness, the tools it called before anything announced them: the MCP tools it has from the start. Kept on disk, so that a new session has them too. */
export async function createToolMemory(file) {
  let entries = {};
  try {
    const raw = JSON.parse(await readFile(file, 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) entries = raw;
  } catch { /* none yet, or unreadable: they are learned again */ }
  let writing = Promise.resolve();
  const names = (id) => (Array.isArray(entries[id]) ? entries[id] : []).filter((name) => typeof name === 'string' && name);
  return {
    names,
    add(id, name) {
      entries[id] = [...names(id).filter((known) => known !== name), name].slice(-KEPT);
      const content = `${JSON.stringify(entries)}\n`;
      writing = writing.then(async () => {
        await mkdir(dirname(file), { recursive: true, mode: 0o700 });
        const temporary = `${file}.${process.pid}.tmp`;
        await writeFile(temporary, content, { mode: 0o600 });
        await rename(temporary, file);
      }).catch(() => { /* it is learned again after the next start */ });
      return writing;
    },
    flush: () => writing,
  };
}
