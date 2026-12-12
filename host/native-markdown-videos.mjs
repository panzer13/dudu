import { createHash } from 'node:crypto';
import { basename, isAbsolute, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ConversationError } from './native-conversation.mjs';
import { assistantMarkdown } from './native-markdown-images.mjs';
import { markdownVideoLinks } from './markdown-video-links.mjs';
import { videoMediaType } from './native-videos.mjs';

function workspaceVideo(source, cwd) {
  if (typeof source !== 'string' || !source || source.length > 4096 || /^[\\/]{2}/u.test(source)
    || /[\u0000-\u001f\u007f]/u.test(source)) return undefined;
  try {
    const destination = process.platform === 'win32' && /^[a-z]:[\\/]/iu.test(source) ? `/${source}` : source;
    const url = new URL(destination, pathToFileURL(cwd + sep));
    if (url.protocol !== 'file:' || url.hostname) return undefined;
    const path = fileURLToPath(url);
    const child = relative(cwd, path);
    if (!child || child === '..' || child.startsWith(`..${sep}`) || isAbsolute(child)
      || /[\u0000-\u001f\u007f]/u.test(child) || !videoMediaType(path)) return undefined;
    return { path: child.split(sep).join('/'), name: basename(path) };
  } catch {
    return undefined;
  }
}

function linksIn(markdown, cwd) {
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) return [];
  const videos = [];
  for (const { source, ...link } of markdownVideoLinks(markdown)) {
    const video = workspaceVideo(source, cwd);
    if (!video) continue;
    const id = createHash('sha256').update(source).digest('hex');
    videos.push({ ...link, ...video, id });
    if (videos.length === 12) break;
  }
  return videos;
}

/** Replace video links in the display Markdown alone, retaining the original for message actions. */
export function markdownVideoPreview(markdown, cwd) {
  const links = linksIn(markdown, cwd);
  if (!links.length) return undefined;
  const previews = [];
  const shown = new Set();
  let result = '';
  let offset = 0;
  for (const { id, name, label, start, end, topLevel } of links) {
    const lineStart = markdown.lastIndexOf('\n', start - 1) + 1;
    const newline = markdown.indexOf('\n', end);
    const standalone = topLevel && !markdown.slice(lineStart, start).trim()
      && !markdown.slice(end, newline < 0 ? markdown.length : newline).trim();
    const encodedName = encodeURIComponent(name).replace(/[()]/gu, (character) => character === '(' ? '%28' : '%29');
    const alt = name.replace(/[&[\]<>\\]/gu, (character) => `&#${character.codePointAt(0)};`);
    const preview = shown.has(id) ? '' : `![${alt}](dudu-video:/${id}/${encodedName})`;
    shown.add(id);
    result += markdown.slice(offset, start);
    if (standalone) {
      if (preview) result += `\n\n${preview}\n\n`;
    } else {
      // Keep a label in prose or a list, with the video on its own line below the reply.
      result += label || name.replace(/[\\`*_[\]<>|~]/gu, '\\$&');
      if (preview) previews.push(preview);
    }
    offset = end;
  }
  return [result.concat(markdown.slice(offset)).trimEnd(), ...previews].filter(Boolean).join('\n\n');
}

/** Resolve only a link parsed from the recorded assistant message the phone is watching. */
export function markdownVideoPath(event, id, cwd) {
  if (typeof id !== 'string' || !/^[a-f0-9]{64}$/u.test(id)) throw new ConversationError('BAD_REQUEST');
  const video = linksIn(assistantMarkdown(event), cwd).find((link) => link.id === id);
  if (!video) throw new ConversationError('NOT_FOUND');
  return video.path;
}

/** Desktop can use the exact authored destination instead of a hashed selector. */
export function desktopMarkdownVideoPath(event, source, cwd) {
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) return undefined;
  if (event?.type !== 'assistant/message' || event.surfaceOp !== 'append'
    || !Array.isArray(event.data?.message?.content)
    || !event.data.message.content.some((block) => block?.type === 'text'
      && markdownVideoLinks(block.text).some((link) => link.source === source))) return undefined;
  return workspaceVideo(source, cwd)?.path;
}
