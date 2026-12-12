import { spawn } from 'node:child_process';
import { Buffer } from 'node:buffer';
const covers = new Map();
let generating = 0;
let executable;

async function firstFrame(source, binary, signal) {
  const file = await source.open();
  try {
    signal.throwIfAborted();
    return await new Promise((resolve, reject) => {
      // Inherit the validated, seekable descriptor as stdin. FFmpeg can find
      // metadata at the end of a MOV without reopening a workspace path.
      const child = spawn(binary, [
        '-hide_banner', '-loglevel', 'error', '-nostdin',
        '-protocol_whitelist', 'fd,pipe', '-threads', '2', '-f', 'mov', '-i', 'fd:',
        '-map', '0:v:0', '-frames:v', '1', '-an', '-sn', '-dn', '-filter_threads', '1',
        '-vf', "scale='min(720,iw)':'min(720,ih)':force_original_aspect_ratio=decrease",
        '-c:v', 'mjpeg', '-threads', '1', '-q:v', '5', '-f', 'image2pipe', 'pipe:1',
      ], { stdio: [file.fd, 'pipe', 'ignore'], signal, windowsHide: true });
      const chunks = [];
      let bytes = 0;
      child.stdout.on('data', (chunk) => {
        bytes += chunk.length;
        if (bytes <= 512 * 1024) chunks.push(chunk);
        else child.kill('SIGKILL');
      });
      child.once('error', reject);
      child.once('close', (code) => resolve(code === 0 && bytes ? Buffer.concat(chunks) : undefined));
    });
  } finally {
    await file.close();
  }
}

export async function videoCover(source, signal) {
  signal.throwIfAborted();
  const cached = covers.get(source.key);
  if (cached) {
    covers.delete(source.key);
    covers.set(source.key, cached);
    return cached;
  }
  if (generating >= 3) throw Object.assign(new Error('TOO_MANY_REQUESTS'), { code: 'TOO_MANY_REQUESTS' });
  generating++;
  try {
    executable ??= import('@seankit/ffmpeg').then(({ path }) => path || 'ffmpeg', () => 'ffmpeg');
    const binary = await executable;
    const frame = await firstFrame(source, binary, AbortSignal.any([signal, AbortSignal.timeout(12_000)]));
    signal.throwIfAborted();
    if (!frame) return undefined;
    const poster = { mediaType: 'image/jpeg', data: frame.toString('base64') };
    covers.set(source.key, poster);
    while (covers.size > 24) covers.delete(covers.keys().next().value);
    return poster;
  } catch (error) {
    signal.throwIfAborted();
    // A player may support a codec that the thumbnail decoder cannot open.
    if (error?.code === 'NOT_FOUND') throw error;
    return undefined;
  } finally {
    generating--;
  }
}
