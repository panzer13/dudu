import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { createDesktopVideoHandler } from '../host/desktop-video.mjs';
import { markdownVideoLinks } from '../host/markdown-video-links.mjs';

test('Desktop serves whole video files named in the recorded assistant reply', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'dudu-desktop-video-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const cwd = join(folder, 'workspace');
  await mkdir(cwd);
  const preview = pathToFileURL(join(cwd, '手机预览 (720p).mp4')).href;
  const master = '高清母版.mov';
  const bytes = Buffer.from('original video bytes');
  await Promise.all([
    writeFile(new URL(preview), bytes),
    writeFile(join(cwd, master), bytes),
    writeFile(join(cwd, 'other.mp4'), bytes),
    writeFile(join(folder, 'outside.mp4'), bytes),
  ]);
  const markdown = [
    `[手机预览版](<${preview}>) · [高清母版][master]`,
    `[master]: ${master}`,
    '[Outside](../outside.mp4) and [Remote](https://example.test/clip.mp4)',
    '`[Code sample](other.mp4)`',
  ].join('\n\n');
  assert.deepEqual(markdownVideoLinks(markdown).slice(0, 2).map(({ name }) => name), ['手机预览 (720p).mp4', master]);
  const data = { message: { content: [{ type: 'text', text: markdown }] } };
  const read = createDesktopVideoHandler(async (id, seq) => ({
    cwd,
    event: id === 'session' && seq === 7 ? { type: 'assistant/message', surfaceOp: 'append', data } : undefined,
  }));
  const request = (source: string, seq = 7) => read(new Request(
    `https://dsh.invalid/api/dudu/desktop-video?${new URLSearchParams({ sessionId: 'session', seq: String(seq), source })}`,
    { headers: { range: 'bytes=0-1' } },
  ));
  for (const [source, mime] of [[preview, 'video/mp4'], [master, 'video/quicktime']]) {
    const response = await request(source);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), mime);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  }
  for (const source of ['other.mp4', '../outside.mp4', 'https://example.test/clip.mp4']) {
    assert.equal((await request(source)).status, 404);
  }
  assert.equal((await request(preview, 8)).status, 404);
});
