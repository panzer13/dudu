import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const source = join(root, 'host/dudu-plugin/ui/assets');
const android = join(root, 'native/android/app/src/main/res/drawable-nodpi');
const ios = join(root, 'native/ios/Dudu/Assets.xcassets');
const scratch = join(root, '.local/issue-icons');
const ink = '#17181B';
mkdirSync(scratch, { recursive: true });
mkdirSync(android, { recursive: true });

const icons = [
  { file: 'gear-six.svg', ios: 'Home-SettingsOutline', android: 'home_settings_outline', size: 24 },
  { file: 'gear-six-fill.svg', ios: 'Home-SettingsSelected', android: 'home_settings_selected', size: 24 },
];

for (const icon of icons) {
  // Trim the viewBox padding to match the neighboring glyphs in the 24 pt/dp slot.
  // The regular path's 16-unit outline plus 4.5 units gives a 2 pt/dp line in the 246-unit viewBox.
  // Use the same outer contour for the selected gear so it doesn't jump on selection.
  const artwork = readFileSync(join(source, icon.file), 'utf8')
    .replaceAll('currentColor', ink)
    .replace('viewBox="0 0 256 256"',
      `viewBox="5 5 246 246" stroke="${ink}" stroke-width="4.5" stroke-linejoin="round"`);
  const file = join(scratch, `${icon.ios}.svg`);
  writeFileSync(file, artwork);
  const set = join(ios, `${icon.ios}.imageset`);
  mkdirSync(set, { recursive: true });
  for (const scale of [2, 3]) {
    execFileSync('rsvg-convert', ['-w', String(icon.size * scale), '-h', String(icon.size * scale),
      file, '-o', join(set, `${icon.ios}@${scale}x.png`)]);
  }
  writeFileSync(join(set, 'Contents.json'), JSON.stringify({
    images: [2, 3].map(scale => ({ idiom: 'universal', filename: `${icon.ios}@${scale}x.png`, scale: `${scale}x` })),
    info: { author: 'xcode', version: 1 },
    properties: { 'template-rendering-intent': 'template' },
  }, null, 2) + '\n');
  execFileSync('rsvg-convert', ['-w', String(icon.size * 4), '-h', String(icon.size * 4),
    file, '-o', join(android, `${icon.android}.png`)]);
}
for (const folder of [
  join(root, 'native/ios/Dudu/Resources/Licenses'),
  join(root, 'native/android/app/src/main/assets/licenses'),
]) {
  mkdirSync(folder, { recursive: true });
  copyFileSync(join(source, 'PHOSPHOR-LICENSE'), join(folder, 'phosphor-icons.txt'));
}
console.log('Synced the approved S1 settings icons.');
