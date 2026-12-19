import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { claudeRuntime as claude } from './.generated/oar/dist/runtimes/claude/index.js';
import { codexRuntime as codex } from './.generated/oar/dist/runtimes/codex/index.js';
import { opencodeRuntime as opencode } from './.generated/oar/dist/runtimes/opencode/index.js';
import { parseOpencodeRelease } from './.generated/oar/dist/runtimes/opencode/version.js';
import { environmentHome } from './.generated/oar/dist/shared/environment-home.js';
import { environmentValue, sessionEnvironment } from './.generated/oar/dist/shared/environment.js';
import { startAppServerClient } from './.generated/oar/dist/runtimes/codex/app-server-client.js';

/** Read native defaults without opening a thread or refreshing every provider's model list. */
export async function codexConfiguration(installation, options = {}, startClient = startAppServerClient) {
  const client = startClient(installation.command, options.env);
  const timer = setTimeout(() => client.kill(), options.timeoutMs ?? 2400);
  try {
    await client.spawned;
    client.handle({ onNotification() {}, onServerRequest() {} });
    await client.request('initialize', { clientInfo: { name: 'dudu-defaults', version: '0' }, capabilities: { experimentalApi: true } });
    client.notify('initialized', {});
    const result = await client.request('config/read', { cwd: options.cwd ?? process.cwd(), includeLayers: false });
    const config = result.config ?? {};
    return {
      ...(typeof config.model === 'string' ? { model: config.model } : {}),
      ...(typeof config.model_reasoning_effort === 'string' ? { effort: config.model_reasoning_effort } : {}),
    };
  } finally {
    clearTimeout(timer);
    client.kill();
    await client.exited;
  }
}

function withDesktopDiscovery(runtime, { binaryEnv, candidates, acceptsVersion, skipWindowsAppAlias = false }) {
  return {
    ...runtime,
    async installation(options = {}) {
      const env = sessionEnvironment(options.env);
      if (environmentValue(env, binaryEnv)) return runtime.installation(options);

      const path = environmentValue(env, 'PATH');
      if (process.platform === 'win32' && skipWindowsAppAlias && path !== undefined) {
        // Windows advertises the Claude GUI as claude.exe in this directory.
        const cliPath = path.split(';').filter((folder) =>
          !/[\\/]Microsoft[\\/]WindowsApps[\\/]?$/i.test(folder.trim().replace(/^"|"$/g, ''))).join(';');
        options = { ...options, env: { ...options.env, PATH: cliPath } };
      }
      const existing = await runtime.installation(options);
      if (existing.kind === 'available') return existing;

      for await (const command of candidates(env)) {
        if (!(await stat(command).catch(() => null))?.isFile()) continue;
        // OAR checks the same executable it will use to open a session.
        const desktop = await runtime.installation({
          ...options, env: { ...options.env, [binaryEnv]: command },
        }).catch(() => null);
        if (desktop?.kind === 'available' && desktop.via === 'executable' && acceptsVersion(desktop.version ?? '')) {
          return desktop;
        }
      }
      return existing;
    },
  };
}

function macAppExecutables(env, appNames, ...locations) {
  return ['/Applications', join(environmentHome(env), 'Applications')].flatMap(folder =>
    appNames.flatMap(name => locations.map(location => join(folder, name, 'Contents', location))));
}

function windowsLocalData(env) {
  return environmentValue(env, 'LOCALAPPDATA') || join(environmentHome(env), 'AppData', 'Local');
}

function claudeDesktopRoots(env) {
  const home = environmentHome(env);
  if (process.platform === 'darwin') return [join(home, 'Library', 'Application Support', 'Claude', 'claude-code')];
  if (process.platform !== 'win32') return [];

  const local = windowsLocalData(env);
  const roaming = environmentValue(env, 'APPDATA') || join(home, 'AppData', 'Roaming');
  const packageFamily = 'Claude_pzs8sxrjxfjjc';
  return [
    join(local, 'Claude-Data', packageFamily, 'claude-code'),
    join(roaming, 'Claude', 'claude-code'),
    join(local, 'Packages', packageFamily, 'LocalCache', 'Roaming', 'Claude', 'claude-code'),
  ];
}

async function subdirectories(folder, pattern) {
  const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
  return entries.filter(entry => entry.isDirectory() && pattern.test(entry.name)).map(entry => entry.name);
}

async function* claudeDesktopExecutables(env) {
  const executable = process.platform === 'win32' ? ['claude.exe'] : ['claude.app', 'Contents', 'MacOS', 'claude'];
  for (const root of claudeDesktopRoots(env)) {
    const versions = await subdirectories(root, /^\d+\.\d+\.\d+$/);
    for (const version of versions.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))) {
      const folder = join(root, version);
      yield join(folder, ...executable);
      for (const build of await subdirectories(folder, /^[a-f\d]{8,64}$/i)) {
        yield join(folder, build, ...executable);
      }
    }
  }
}

function opencodeDesktopExecutables(env) {
  if (process.platform === 'darwin') {
    return macAppExecutables(env, ['OpenCode.app', 'OpenCode Beta.app'], 'Resources/opencode-cli', 'MacOS/opencode-cli');
  }
  if (process.platform !== 'win32') return [];

  const local = windowsLocalData(env);
  const programFiles = environmentValue(env, 'ProgramFiles');
  return [
    join(local, 'Programs', 'OpenCode', 'resources', 'opencode-cli.exe'),
    join(local, 'OpenCode', 'opencode-cli.exe'),
    ...(programFiles ? [join(programFiles, 'OpenCode', 'resources', 'opencode-cli.exe')] : []),
  ];
}

export const claudeRuntime = withDesktopDiscovery(claude, {
  binaryEnv: 'OAR_CLAUDE_BIN',
  candidates: claudeDesktopExecutables,
  acceptsVersion: version => /^\d+\.\d+\.\d+\S* \(Claude Code\)$/.test(version),
  skipWindowsAppAlias: true,
});

export const codexRuntime = withDesktopDiscovery({ ...codex, configuration: codexConfiguration }, {
  binaryEnv: 'OAR_CODEX_BIN',
  candidates: env => process.platform === 'darwin'
    ? macAppExecutables(env, ['ChatGPT.app', 'Codex.app'], 'Resources/codex-cli/bin/codex')
    : [],
  acceptsVersion: version => /^codex-cli \d+\.\d+\.\d+/.test(version),
});

export const opencodeRuntime = withDesktopDiscovery(opencode, {
  binaryEnv: 'OAR_OPENCODE_BIN',
  candidates: opencodeDesktopExecutables,
  acceptsVersion: version => parseOpencodeRelease(version) !== undefined,
});
