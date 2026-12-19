import { Buffer } from 'node:buffer';
import { constants } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';
import { ConversationError } from './native-conversation.mjs';

// Only the legacy JSON reader aggregates bytes. The native file route streams without this cap.
const MAX_ENCODED_BYTES = 16 * 1024 * 1024;
const types = Object.freeze({ mp4: 'video/mp4', m4v: 'video/x-m4v', mov: 'video/quicktime' });
const fail = (code) => { throw new ConversationError(code); };
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

export function videoMediaType(name) {
  const extension = basename(name).split('.').at(-1).toLowerCase();
  return Object.hasOwn(types, extension) ? types[extension] : undefined;
}

/** Only durable file references from the owning user-message event are eligible. */
export function videoFromBlock(block) {
  const ref = block?.type === 'file' ? block.attachment : undefined;
  if (!ref || !/^sha256:[a-f0-9]{64}$/u.test(ref.attachmentId ?? '')
    || typeof ref.name !== 'string' || /[/\\\x00-\x1f]/u.test(ref.name)
    || !Number.isSafeInteger(ref.bytes) || ref.bytes < 1) return undefined;
  const mediaType = videoMediaType(ref.name);
  return mediaType ? { attachment: { attachmentId: ref.attachmentId, name: ref.name, bytes: ref.bytes }, mediaType } : undefined;
}

/** Read through DSH's integrity-checking attachment provider, never a phone-supplied path. */
export async function readVideoFile(coordinates, store, signal) {
  const video = openVideoFile(coordinates, store, signal);
  if (video.bytes > MAX_ENCODED_BYTES) fail('LIMIT_EXCEEDED');
  const chunks = [];
  for await (const chunk of video.data) chunks.push(chunk);
  return { name: video.name, mediaType: video.mediaType, dataBase64: Buffer.concat(chunks, video.bytes).toString('base64') };
}

export function openVideoFile(coordinates, store, signal) {
  if (!coordinates || Object.keys(coordinates).some((key) => key !== 'attachment')) fail('BAD_REQUEST');
  const video = videoFromBlock({ type: 'file', attachment: coordinates.attachment });
  if (!video) fail('BAD_REQUEST');
  if (typeof store?.readFileStream !== 'function') fail('UNSUPPORTED');
  return {
    name: video.attachment.name, mediaType: video.mediaType, bytes: video.attachment.bytes,
    data: (async function* () {
      let size = 0;
      for await (const chunk of store.readFileStream(video.attachment, signal)) {
        signal?.throwIfAborted();
        size += chunk.byteLength;
        if (size > video.attachment.bytes) fail('LIMIT_EXCEEDED');
        yield chunk;
      }
      signal?.throwIfAborted();
      if (size !== video.attachment.bytes) fail('NOT_FOUND');
    })(),
  };
}

/** A seekable view of a specific file version. Every read opens and validates its own descriptor. */
export function seekableVideo(path, { name, mediaType, info, inspect = (handle) => handle.stat() }) {
  if (!info.isFile() || !Number.isSafeInteger(info.size) || info.size < 1) fail('NOT_FOUND');
  const bytes = info.size;
  async function openVerified() {
    const handle = await open(path, READ_FLAGS).catch(() => fail('NOT_FOUND'));
    try {
      const current = await inspect(handle);
      if (!current.isFile() || current.size !== bytes || current.ino !== info.ino
        || current.dev !== info.dev || current.mtimeMs !== info.mtimeMs || current.ctimeMs !== info.ctimeMs) fail('NOT_FOUND');
      return handle;
    } catch (error) {
      await handle.close();
      throw error;
    }
  }
  return {
    name, mediaType, bytes,
    key: JSON.stringify([path, info.dev, info.ino, bytes, info.mtimeMs, info.ctimeMs]),
    open: openVerified,
    async *read(start, end, signal) {
      signal?.throwIfAborted();
      const handle = await openVerified();
      try {
        let delivered = 0;
        for await (const chunk of handle.createReadStream({ autoClose: false, start, end, signal })) {
          delivered += chunk.byteLength;
          yield chunk;
        }
        if (delivered !== end - start + 1) fail('NOT_FOUND');
      } finally {
        await handle.close();
      }
    },
  };
}

/** Use the attachment provider's documented local path for random access to an authorized receipt. */
export async function seekableVideoFile(coordinates, store) {
  const video = videoFromBlock({ type: 'file', attachment: coordinates.attachment });
  if (!video) fail('BAD_REQUEST');
  const path = store?.fileHostPath?.(video.attachment);
  if (typeof path !== 'string' || !isAbsolute(path)) fail('UNSUPPORTED');
  const info = await stat(path).catch(() => fail('NOT_FOUND'));
  if (info.size !== video.attachment.bytes) fail('NOT_FOUND');
  return seekableVideo(path, { name: video.attachment.name, mediaType: video.mediaType, info });
}

/** The players only issue single byte ranges. Support suffix ranges for a MOV's trailing index. */
export function videoByteRange(header, size) {
  if (header === undefined) return { start: 0, end: size - 1 };
  if (typeof header !== 'string' || header.length > 64) return undefined;
  const range = /^bytes=(\d*)-(\d*)$/iu.exec(header);
  if (!range || (!range[1] && !range[2])) return undefined;
  const first = Number(range[1]);
  const last = range[2] ? Number(range[2]) : size - 1;
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last)) return undefined;
  if (!range[1]) return last ? { start: Math.max(0, size - last), end: size - 1 } : undefined;
  if (first >= size || first > last) return undefined;
  return { start: first, end: Math.min(last, size - 1) };
}
