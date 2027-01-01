// Claude Code's own task list, shown as DSH's: every change of it is written to the session as DSH's `todo/write` (the whole list), which DSH's
// to-do panel above the composer and the phones already draw. Claude changes one task at a time and names it by its number, so the list is kept here;
// after a restart it is read back from the calls and results in the session's log.

const STATUSES = new Set(['pending', 'in_progress', 'completed']);
const TOOLS = new Set(['TaskCreate', 'TaskUpdate', 'TodoWrite']);
const lists = new WeakMap(); // DSH session -> { nativeSessionId, run, tasks, newTurn }

const word = (value) => (typeof value === 'string' ? value.trim() : '');
const parsed = (value) => { try { return typeof value === 'string' ? JSON.parse(value) : value; } catch { return undefined; } };
const outputOf = (message) => (Array.isArray(message?.content) ? message.content : []).filter((block) => block?.type === 'text').map((block) => block.text).join('\n');

/** One finished call of a task tool, applied to the list. -> whether the list changed. */
function apply(list, name, args, output) {
  const { tasks } = list;
  if (name === 'TodoWrite') { // the whole list at once: what Claude Code had before the task tools
    if (!Array.isArray(args?.todos)) return false;
    tasks.clear();
    args.todos.forEach((todo, index) => {
      if (word(todo?.content)) tasks.set(index + 1, { content: word(todo.content), status: STATUSES.has(todo.status) ? todo.status : 'pending' });
    });
  } else if (name === 'TaskCreate') {
    const id = Number(/^Task #(\d+) created successfully/.exec(output)?.[1]);
    const content = word(args?.subject);
    if (!id || !content) return false;
    // A number that is taken, or a new turn after everything was done: Claude has begun another list.
    if (tasks.has(id) || list.newTurn && [...tasks.values()].every((task) => task.status === 'completed')) tasks.clear();
    tasks.set(id, { content, status: 'pending' });
  } else {
    const id = Number(String(args?.taskId ?? '').replace(/^#/, ''));
    const task = tasks.get(id);
    if (!task || !/^Updated task #/.test(output)) return false;
    if (args.status === 'deleted') tasks.delete(id);
    else tasks.set(id, { content: word(args.subject) || task.content, status: STATUSES.has(args.status) ? args.status : task.status });
  }
  list.newTurn = false;
  return true;
}

/** The list as the session's log tells it. Another native session (an agent switch, a fresh start) has a list of its own. */
function restore(session, nativeSessionId) {
  const list = { nativeSessionId, tasks: new Map(), newTurn: true };
  const calls = new Map();
  for (const { type, data } of session.snapshotEvents?.() ?? []) {
    if (type === 'turn/start') list.newTurn = true;
    else if (type === 'assistant/message') {
      const native = data.message?.source?.replayState?.nativeSessionId;
      if (native && native !== nativeSessionId) continue;
      for (const block of Array.isArray(data.message?.content) ? data.message.content : []) {
        if (block?.type === 'tool-call' && TOOLS.has(block.name)) calls.set(block.id, block);
      }
    } else if (type === 'tool/result') {
      const call = calls.get(data.message?.toolCallId ?? data.message?.source?.callId);
      if (call && data.message.isError !== true) apply(list, call.name, parsed(call.arguments), outputOf(data.message));
    }
  }
  return list;
}

/** Two tasks may have the same words; DSH tells the rows apart by them. */
function todosOf(tasks) {
  const seen = new Map();
  return [...tasks].sort(([a], [b]) => a - b).map(([, { content, status }]) => {
    const count = (seen.get(content) ?? 0) + 1;
    seen.set(content, count);
    return { content: count > 1 ? `${content} (${count})` : content, status };
  });
}

/** What a task tool's mirror does with the result (`onResult` of a tool's spec). A list that cannot be written never fails the tool. */
export const recordTodos = (name) => ({ args, output, session, run }) => {
  if (typeof session?.append !== 'function') return;
  try {
    let list = lists.get(session);
    if (list?.nativeSessionId !== run.nativeSessionId) lists.set(session, list = { ...restore(session, run.nativeSessionId), run });
    if (list.run !== run) Object.assign(list, { run, newTurn: true });
    if (apply(list, name, args, output)) session.append('todo/write', { todos: todosOf(list.tasks) });
  } catch (error) { console.warn(`[dudu] Claude's task list could not be shown: ${error?.message ?? error}`); }
};
