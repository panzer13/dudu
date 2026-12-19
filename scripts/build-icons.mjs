import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

const names = {
  menu: 'menu', panel: 'panel-right', new: 'square-pen', plus: 'plus',
  close: 'x', back: 'chevron-left', settings: 'settings',
  down: 'chevron-down', check: 'check', photo: 'camera',
  keyboard: 'keyboard', voice: 'audio-lines', add: 'circle-plus',
  search: 'search', file: 'paperclip', goal: 'target', plan: 'list-todo',
  feedback: 'message-square', compact: 'archive', permission: 'shield-check',
  model: 'bot', export: 'download',
  plugins: 'layers', automation: 'clock', insights: 'notebook-text',
  options: 'ellipsis', folder: 'folder', list: 'list', recent: 'clock',
  computer: 'monitor',
};
const icons = {};
await mkdir(new URL('../src/generated/', import.meta.url), { recursive: true });
for (const [name, filename] of Object.entries(names)) {
  // Resolve through the package exports instead of a literal node_modules path:
  // a git-installed harness-mobile has no node_modules/lucide-react-native of its
  // own under pnpm's isolated layout, but normal resolution still finds it.
  const source = await readFile(fileURLToPath(import.meta.resolve(`lucide-react-native/icons/${filename}`)), 'utf8');
  const literal = source.match(/const __iconData = (\{[\s\S]*?\n\});/)?.[1];
  if (!literal) throw new Error(`Missing Lucide icon data: ${filename}`);
  // Read the library's data without importing its React Native renderer into Node.
  const { node } = runInNewContext(`(${literal})`, {}, { timeout: 1000 });
  const shapes = node.map(([tag, attrs]) => `<${tag} ${Object.entries(attrs)
    .filter(([key]) => key !== 'key')
    .map(([key, value]) => `${key}="${String(value).replaceAll('&', '&amp;').replaceAll('"', '&quot;')}"`).join(' ')}/>`).join('');
  icons[name] = `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${shapes}</svg>`;
}
await writeFile(new URL('../src/generated/mobile-icons.ts', import.meta.url),
  '// Lucide icons (ISC). Generated from lucide-react-native by scripts/build-icons.mjs.\n'
  + `export const MOBILE_ICONS = ${JSON.stringify(icons)};\n`);
