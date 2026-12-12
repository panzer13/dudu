// Only the derived key for this release goes in an official plugin. Go receives the generated
// declaration via a private temporary overlay, never through a command line or build-info flag.
import { execFileSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { access, copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const relay = fileURLToPath(new URL('../relay/', import.meta.url));
const defaultOrigin = 'https://dudu-relay.nature-lang.cn';
const targets = [
  ['darwin-arm64', 'darwin', 'arm64'], ['darwin-x64', 'darwin', 'amd64'],
  ['linux-arm64', 'linux', 'arm64'], ['linux-x64', 'linux', 'amd64'],
  ['win32-arm64.exe', 'windows', 'arm64'], ['win32-x64.exe', 'windows', 'amd64'],
];

function batchKey(batch, seed) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/u.test(batch) || !/^[0-9a-f]{64}$/iu.test(seed)) {
    throw new Error('Relay packaging requires a valid batch and 32-byte hex seed.');
  }
  return createHmac('sha256', Buffer.from(seed, 'hex')).update('dudu-relay-batch-v1\n' + batch).digest();
}

export async function buildRelayEnrollment({ output, batch, seed, origin = defaultOrigin }) {
  const key = batchKey(batch, seed);
  const url = new URL(origin);
  if (url.protocol !== 'https:' || url.origin !== origin) throw new Error('Relay enrollment requires an HTTPS origin.');
  const temp = await mkdtemp(join(tmpdir(), 'dudu-enroll-build-'));
  try {
    const source = join(temp, 'release.go');
    await writeFile(source, 'package main\nvar batch = ' + JSON.stringify(batch) + '\nvar origin = ' + JSON.stringify(origin) +
      '\nvar key = []byte{' + Array.from(key).join(',') + '}\n', { mode: 0o600 });
    const overlay = join(temp, 'overlay.json');
    await writeFile(overlay, JSON.stringify({ Replace: { [join(relay, 'cmd/dudu-enroll/release.go')]: source } }), { mode: 0o600 });
    await mkdir(output, { recursive: true });
    const goEnv = { ...process.env, DUDU_RELAY_RELEASE_SEED: '', CGO_ENABLED: '0' };
    for (const [name, goos, goarch] of targets) {
      execFileSync('go', ['build', '-mod=readonly', '-trimpath', '-buildvcs=false', '-ldflags=-s -w',
        '-overlay', overlay, '-o', join(output, name), './cmd/dudu-enroll'], {
        cwd: relay, stdio: ['ignore', 'ignore', 'inherit'], env: { ...goEnv, GOOS: goos, GOARCH: goarch },
      });
    }
    await copyFile(new URL('../licenses/go.txt', import.meta.url), join(output, 'Go-LICENSE.txt'));
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

// Check what npm actually installed, including the executable bit and the plugin's helper path.
export async function verifyPackagedEnrollment(runtime, { batch, seed, origin = defaultOrigin }) {
  for (const [name] of targets) await access(join(runtime, 'relay-enrollment', name));
  const { releaseProof } = await import(pathToFileURL(join(runtime, 'relay-client.mjs')).href);
  const pub = randomBytes(32);
  const challenge = randomBytes(40).toString('base64url');
  const result = await releaseProof(origin, pub, challenge);
  const expected = createHmac('sha256', batchKey(batch, seed))
    .update(['dudu-relay-enroll-v1', batch, pub.toString('base64url'), challenge].join('\n')).digest('base64url');
  if (result.batch !== batch || result.proof !== expected) throw new Error('Packaged Relay enrollment proof did not verify.');
}

// Provisioning runs on the publisher's machine. Only the derived key goes through the pipe.
if (import.meta.main) {
  if (process.argv.length !== 4 || process.argv[2] !== 'batch-key' || process.stdin.isTTY || process.stdout.isTTY) {
    throw new Error('Usage: node scripts/build-relay-enrollment.mjs batch-key <batch> <seed-file | <provisioning command>');
  }
  process.stdout.write(batchKey(process.argv[3], readFileSync(0, 'utf8').trim()).toString('hex') + '\n');
}
