import { readSessionHistory, scanSessionHistory } from '../../dsh-session-history.mjs';
import { isHarness } from '../catalog.mjs';

const quote = (value) => /^[a-z0-9_-]+$/i.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`;

function identityOfEvent(event) {
  const source = event?.type === 'assistant/message' && event.data?.message?.source;
  const replay = source?.replayState;
  if (isHarness(replay?.harness) && source.provider === replay.harness &&
    typeof replay.nativeSessionId === 'string' && replay.nativeSessionId.length > 0) {
    return { provider: replay.harness, id: replay.nativeSessionId };
  }
  return null;
}

/** Only a harness's own persisted assistant source establishes its native continuation identity. */
export function nativeIdentity(events = []) {
  for (let i = events.length - 1; i >= 0; i--) {
    const found = identityOfEvent(events[i]);
    if (found) return found;
  }
  return null;
}

/** Scan backwards without cloning a live session or warming DSH's cold full-history query cache. */
export async function findNativeIdentity({ id, persistence, live, controller, query, signal }) {
  let found = null;
  const scanned = await scanSessionHistory({
    id, persistence, live, signal, direction: 'backward',
    visit(page) {
      for (let i = page.length - 1; i >= 0; i--) {
        found = identityOfEvent(page[i]);
        if (found) return true;
      }
      return false;
    },
  });
  if (scanned) return found;
  const { events } = await readSessionHistory({ controller, query }, id, signal);
  return nativeIdentity(events);
}

/** The native continuation identity is separate from DSH's own session id. */
export async function sessionInfo({ key, links, controller, query, persistence, live }) {
  if (!key) return {};
  let [provider, ...parts] = key.split(':');
  let id = parts.join(':');
  if (provider === 'dsh') {
    let native = links?.nativeKey(id);
    if (!native) {
      const identity = await findNativeIdentity({ id, persistence, live, controller, query });
      if (identity) native = `${identity.provider}:${identity.id}`;
    }
    if (native) { [provider, ...parts] = native.split(':'); id = parts.join(':'); }
  }
  const command = provider === 'claude' ? `claude --resume ${quote(id)}` : provider === 'codex' ? `codex resume ${quote(id)}` : provider === 'pi' ? `pi --session ${quote(id)}` : null;
  return { sessionId: id, provider, command };
}
