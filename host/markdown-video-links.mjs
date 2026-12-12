import { fromMarkdown } from 'mdast-util-from-markdown';

/** Collect authored local video links and references in document order. */
export function markdownVideoLinks(markdown) {
  if (typeof markdown !== 'string' || !markdown.includes('[') || !/\.(?:mp4|m4v|mov)/iu.test(markdown)) return [];
  const root = fromMarkdown(markdown);
  const definitions = new Map();
  const links = [];
  const paragraphs = new Set(root.children.filter((node) => node.type === 'paragraph'));
  const nodes = [{ node: root }];
  while (nodes.length) {
    const { node, parent } = nodes.pop();
    if (node.type === 'definition' && !definitions.has(node.identifier)) definitions.set(node.identifier, node.url);
    if (['link', 'linkReference', 'image', 'imageReference'].includes(node.type) && node.position) {
      links.push({ node, topLevel: paragraphs.has(parent) });
    } else if (node.children) {
      nodes.push(...node.children.toReversed().map((child) => ({ node: child, parent: node })));
    }
  }
  return links.flatMap(({ node, topLevel }) => {
    const source = node.url ?? definitions.get(node.identifier);
    const name = localVideoName(source);
    if (!name) return [];
    const labelStart = node.children?.[0]?.position?.start.offset;
    const labelEnd = node.children?.at(-1)?.position?.end.offset;
    return [{
      source, name, topLevel, start: node.position.start.offset, end: node.position.end.offset,
      label: labelStart === undefined ? undefined : markdown.slice(labelStart, labelEnd),
    }];
  });
}

function localVideoName(source) {
  if (!source || source.length > 4096 || /^[\\/]{2}/u.test(source) || /[\u0000-\u001f\u007f]/u.test(source)) return undefined;
  try {
    const url = new URL(/^[a-z]:[\\/]/iu.test(source) ? `/${source}` : source, 'file:///');
    if (url.protocol !== 'file:' || url.hostname) return undefined;
    const path = decodeURIComponent(url.pathname);
    if (/[\u0000-\u001f\u007f]/u.test(path) || !/\.(?:mp4|m4v|mov)$/iu.test(path)) return undefined;
    return path.split('/').at(-1);
  } catch {
    return undefined;
  }
}
