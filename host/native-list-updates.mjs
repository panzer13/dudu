import { understands } from './native-client.mjs';
import { nativeLocale } from './native-locale.mjs';
import { BOARD_LIST, BOARD_SYNC, isBoardList } from './native-board-sync.mjs';

const feeds = {
  board: ['board.list', BOARD_LIST],
  sessions: ['session.list', { archived: false }],
  todo: ['inbox.list', { tab: 'todo' }],
  done: ['inbox.list', { tab: 'done' }],
};
const topics = {
  'board.changed': ['board', 'sessions'],
  'sessions.changed': ['sessions'],
  'inbox.changed': ['todo', 'done'],
};
const MAX_UPDATE_BYTES = 16 * 1024;
const UPDATE_WAIT_MS = 2_500;

function feedOf(method, params) {
  if (method === 'board.list' && isBoardList(params)) return 'board';
  if (method === 'session.list' && params.archived !== true) return 'sessions';
  if (method === 'inbox.list' && !params.cursor && !params.connector?.length) {
    if (!params.tab || params.tab === 'todo') return 'todo';
    if (params.tab === 'done') return 'done';
  }
}

/**
 * A list read establishes the version the phone received on this paired connection. Attach changes
 * to the existing long poll when it picks up a notification, so queued notifications can still
 * coalesce. The phone checks the base again and resynchronizes if it missed a reply.
 */
export function createNativeListUpdates(read) {
  const subscribers = new WeakMap();
  const flights = new Map();
  const enabled = (connection) => understands(connection.client, 'lists.push');

  function readUpdate(feed, held, connection) {
    const [method, params] = feeds[feed];
    const key = JSON.stringify([feed, held.version, held.locale, connection.client.capabilities]);
    let flight = flights.get(key);
    if (!flight) {
      flight = Promise.resolve()
        .then(() => read(method, { ...params, known: held.version }, connection))
        .finally(() => flights.delete(key));
      flights.set(key, flight);
    }
    return flight;
  }

  async function preparedAnswer(feed, base, connection) {
    let timer;
    try {
      const deadline = new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), UPDATE_WAIT_MS);
        timer.unref?.();
      });
      return await Promise.race([readUpdate(feed, base, connection), deadline]);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    record(connection, method, params, result) {
      if (!enabled(connection) || typeof result?.version !== 'string') return;
      const feed = feedOf(method, params);
      if (!feed || feed === 'board' && understands(connection.client, BOARD_SYNC)) return;
      let held = subscribers.get(connection);
      if (!held) subscribers.set(connection, held = new Map());
      held.set(feed, { version: result.version, locale: nativeLocale() });
    },

    async events(connection, events, signal) {
      if (!enabled(connection)) return events;
      const held = subscribers.get(connection);
      const prepared = [];
      for (const event of events) {
        const affected = topics[event.topic];
        if (!affected) {
          prepared.push(event);
          continue;
        }
        const candidates = await Promise.all(affected.filter((feed) => held?.has(feed)).map(async (feed) => {
          const base = held.get(feed);
          if (base.locale !== nativeLocale()) return [feed, null];
          const answer = await preparedAnswer(feed, base, connection);
          if (held.get(feed) !== base || signal?.aborted || connection.closed) return [feed, null];
          const update = typeof answer?.version === 'string' && (
            answer.unchanged === true && answer.version === base.version
            || answer.delta?.base === base.version && Buffer.byteLength(JSON.stringify(answer)) <= MAX_UPDATE_BYTES
          );
          if (!update) return [feed, null];
          if (answer.delta) held.set(feed, { ...base, version: answer.version });
          return [feed, answer];
        }));
        prepared.push({ ...event, params: { ...event.params, updates: Object.fromEntries(candidates) } });
      }
      return prepared;
    },
  };
}
