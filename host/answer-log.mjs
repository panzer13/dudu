// The big answers the phone's API gave, one line each, in `<folder>/diagnostics/answers.jsonl` (owner, 2026-12-10: 「225K 那一项必须调查出来是什么」). A Relay's own log says how many bytes an answer
// was but not which call it was for; this says it, here, on the computer: the time, the call (`session.list`), the bytes of the answer as the plugin made it (`raw`) and as it was sent (`sent`,
// smaller when it was gzipped for a phone that comes through Relay), whether the phone came through Relay, and how long the call took. Only answers of `ANSWER_LOG_MIN_BYTES` or more are told, so
// the file stays small; local to this computer and bounded: no content, no title, no address, no token.

import { Buffer } from 'node:buffer';
import { appendFile, chmod, mkdir, rename, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';

export const ANSWER_LOG_MIN_BYTES = 20 * 1024;
const MAX_BYTES = 256 * 1024;
const MAX_PENDING = 64;
const TRAFFIC_WINDOW_MS = 60_000;
const METHOD = /^[a-z][a-z0-9._-]{0,47}$/u;

function rotatingLog(folder, name) {
  const directory = join(folder, 'diagnostics');
  const file = join(directory, name);
  let tail = Promise.resolve();
  let pending = 0;
  return {
    append(entry) {
      if (pending >= MAX_PENDING) return;
      const text = JSON.stringify(entry) + '\n';
      pending++;
      tail = tail.then(async () => {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const size = await stat(file).then((value) => value.size, (error) => {
          if (error.code !== 'ENOENT') throw error;
          return 0;
        });
        if (size + Buffer.byteLength(text) > MAX_BYTES) {
          await unlink(file + '.1').catch((error) => { if (error.code !== 'ENOENT') throw error; });
          await rename(file, file + '.1');
        }
        await appendFile(file, text, { mode: 0o600 });
        await chmod(file, 0o600);
      }).catch(() => {}).finally(() => { pending--; });
    },
    flush: () => tail,
  };
}

export function createAnswerLog(folder, { now = Date.now } = {}) {
  const answers = rotatingLog(folder, 'answers.jsonl');
  const traffic = rotatingLog(folder, 'traffic.jsonl');
  const calls = new Map();
  let since;
  let timer;

  // Idle event polls and small replies count too. Write one summary per window
  // rather than doing a filesystem write for every completed HTTP request.
  function flushTraffic() {
    clearTimeout(timer);
    timer = undefined;
    if (!calls.size) return;
    traffic.append({ since, timestamp: now(), calls: [...calls.values()] });
    calls.clear();
  }

  return {
    record({ method, raw, sent, relay, ms }) {
      if (!METHOD.test(method) || !Number.isSafeInteger(raw) || raw < ANSWER_LOG_MIN_BYTES) return;
      answers.append({
        timestamp: now(), method, raw, sent: Number.isSafeInteger(sent) ? sent : null, relay: relay === true, ms: Number.isFinite(ms) ? Math.round(ms) : null,
      });
    },
    recordTraffic({ method, kind, relay, requestBytes, responseBytes }) {
      // The server supplies only recognized RPC names and fixed response kinds.
      const route = relay ? 'relay' : 'direct';
      const key = `${route}:${method}:${kind ?? ''}`;
      let call = calls.get(key);
      if (!call) {
        call = { route, method, kind, count: 0, requestBytes: 0, responseBytes: 0, maxResponseBytes: 0 };
        calls.set(key, call);
      }
      call.count++;
      call.requestBytes += requestBytes;
      call.responseBytes += responseBytes;
      call.maxResponseBytes = Math.max(call.maxResponseBytes, responseBytes);
      if (timer === undefined) {
        since = now();
        timer = setTimeout(flushTraffic, TRAFFIC_WINDOW_MS);
        timer.unref();
      }
    },
    async flush() {
      flushTraffic();
      await Promise.all([answers.flush(), traffic.flush()]);
    },
  };
}
