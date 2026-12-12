import { Readable } from 'node:stream';
import { createNativeFiles } from './native-files.mjs';
import { desktopMarkdownVideoPath } from './native-markdown-videos.mjs';
import { LONG_POLL_MS } from './long-poll.mjs';
import { withAbort } from './providers/async.mjs';

const headers = {
  'cache-control': 'private, no-store',
  'content-security-policy': "sandbox; default-src 'none'",
  'x-content-type-options': 'nosniff',
};

/** Serve the original file named by one saved assistant reply through DSH's authenticated Fetch route. */
export function createDesktopVideoHandler(readEvent) {
  return async (request) => {
    const search = new URL(request.url).searchParams;
    const id = search.get('sessionId');
    const seq = Number(search.get('seq'));
    const source = search.get('source');
    const empty = (status) => new Response(null, { status, headers });
    if (!id || id.length > 256 || !/^\d+$/u.test(search.get('seq') ?? '') || !Number.isSafeInteger(seq)
      || !source || source.length > 4096) return empty(400);
    const deadline = AbortSignal.timeout(LONG_POLL_MS);
    const signal = AbortSignal.any([request.signal, deadline]);
    try {
      const { event, cwd } = await withAbort(readEvent(id, seq, signal), signal);
      const path = desktopMarkdownVideoPath(event, source, cwd);
      if (!path) return empty(404);
      const files = createNativeFiles({ getSessionRow: () => ({ id, cwd }) });
      const video = await withAbort(files.videoSource({ id, path }), signal);
      signal.throwIfAborted();
      // One ordinary file response. The player receives a complete Blob, so its
      // controls can seek locally without using the mobile range/ticket protocol.
      const stream = Readable.from(video.read(0, video.bytes - 1, signal), { objectMode: false, signal });
      const data = Readable.toWeb(stream, { strategy: { highWaterMark: 1 } });
      return new Response(data, {
        headers: { ...headers, 'content-type': video.mediaType, 'content-length': String(video.bytes) },
      });
    } catch {
      return empty(deadline.aborted ? 504 : 404);
    }
  };
}
