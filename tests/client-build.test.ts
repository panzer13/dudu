import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';
import { buildClient, scopeCss } from '../scripts/build-client.mjs';

const require = createRequire(import.meta.url);

test('the interface CSS is scoped under .dudu and carries no cascade layers', async () => {
  const css: string = await scopeCss([
    '@layer utilities{.p-2{padding:8px}@media (min-width:1px){.m-1{margin:4px}}}',
    ':root{--x:1}*{margin:0}*::before{margin:0}button,input{color:red}',
    'body[data-ds-dark-theme] .dudu{--y:2}@keyframes spin{from{opacity:0}to{opacity:1}}',
  ].join(''));
  assert.ok(!css.includes('@layer'), 'layers must be unwrapped so DSH\'s unlayered CSS cannot beat ours');
  assert.match(css, /\.dudu \.p-2\{/);
  assert.match(css, /\.dudu \.m-1\{/);
  assert.match(css, /\.dudu\{--x:1\}/, ':root becomes the container itself');
  assert.match(css, /\.dudu \*\{/);
  assert.match(css, /\.dudu \*::before\{/);
  assert.match(css, /\.dudu button,\s*\.dudu input\{/);
  assert.match(css, /body\[data-ds-dark-theme\] \.dudu\{--y:2\}/, 'the dark-mode rule is already scoped by hand and must not be prefixed again');
  assert.ok(!css.includes('.dudu .dudu'), 'nothing is prefixed twice');
  assert.match(css, /@keyframes spin\{from\{opacity:0\}to\{opacity:1\}\}/, 'keyframe selectors are not selectors');
});

test('the built client gives the 嘟嘟 panel the interface and needs only what every DSH provides', async () => {
  const built = await buildClient();
  // DSH's loader hands the shell a `require` that knows its seed table: react, react-dom and DSH's own packages. Anything else
  // the interface asks for (it once asked for @tanstack/react-virtual, which only newer DSH builds seed) fails to load there.
  const seeds: Record<string, unknown> = {
    react: require('react'), 'react/jsx-runtime': require('react/jsx-runtime'),
    'react-dom': require('react-dom'), 'react-dom/client': require('react-dom/client'),
    '@deepseek-ai/dsh-client-ui-primitives': { Button: 'button', Input: 'input' },
  };
  const asked: string[] = [];
  const loaded: Array<{ id: string; factory: (require: (name: string) => unknown) => { name: string; apply: (ctx: unknown) => void } }> = [];
  const styles: string[] = [];
  const sandbox: Record<string, unknown> = {
    window: { __ModuleLoader__: { load: (module: never) => loaded.push(module) }, addEventListener() {}, removeEventListener() {} },
    document: { baseURI: 'https://dsh.invalid/', body: {}, querySelectorAll: () => [], documentElement: { style: {}, dataset: { platform: 'darwin' } }, createElement: () => ({ remove() {} }), head: { appendChild: (style: { textContent: string }) => styles.push(style.textContent) }, addEventListener() {}, removeEventListener() {} },
    // This loader VM has no rendered conversation; provide only the observer lifecycle it installs.
    MutationObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: () => 1, cancelAnimationFrame() {},
    console, clearTimeout, clearInterval, queueMicrotask, URL,
    // The grid library reads the browser's identity when it loads.
    navigator: { userAgent: 'node', platform: 'node' },
    // The shell's own timers (navigation reporting retries) must not keep the test process alive.
    setTimeout: (work: () => void, delay?: number) => setTimeout(work, delay).unref(),
    setInterval: (work: () => void, delay?: number) => setInterval(work, delay).unref(),
  };
  vm.runInNewContext(built.text, sandbox);
  assert.equal(loaded.length, 1);
  // DSH's loader waits for the script to register under the package's own name; any other id and the whole interface never starts
  // (the panel vanished from the sidebar when the package became dsh-dudu and this id stayed dudu).
  assert.equal(loaded[0].id, JSON.parse(readFileSync(new URL('../host/dudu-plugin/package.json', import.meta.url), 'utf8')).name);
  const plugin = loaded[0].factory((name) => {
    asked.push(name);
    if (!(name in seeds)) throw new Error(`require("${name}") is not in DSH's seed table`);
    return seeds[name];
  });
  assert.equal(plugin.name, 'dudu');
  assert.deepEqual(asked.filter((name) => !(name in seeds)), []);

  // Apply the shell the way DSH does and look at what the panel registers in the `main` slot.
  let main: (() => { type: unknown; props: { request: unknown; logo?: string; actions?: {
    openSession?: (target: unknown, options?: unknown) => Promise<void>;
    sessionExpansion?: {
      getSnapshot: () => { sessionId: string } | null;
      capturePage: (state: Map<string, unknown>) => void;
      takePage: () => Map<string, unknown>;
      restore: (sessionId: string) => boolean;
    };
    retainSession?: (target: unknown, options?: unknown) => Promise<any>;
    pickProjectDirectory?: () => Promise<string | null>;
  } } }) | undefined;
  const disposers: Array<() => void> = [];
  const nativeCalls: string[] = [];
  const opened: string[] = [];
  let restored = false;
  let sessionList = { ids: ['cached'], byId: { cached: { id: 'cached' } } as Record<string, { id: string }> };
  let refreshSessions = async () => {};
  let retainSession = (_id: string, _options: unknown): any => { throw new Error('Unexpected retain'); };
  let directoryPicks = 0;
  let activePanelId: string | null = 'dudu';
  const panelListeners = new Set<() => void>();
  const layoutService = {
    panelInfo: {
      getSnapshot: () => ({ activePanelId }),
      subscribe(listener: () => void) { panelListeners.add(listener); return () => panelListeners.delete(listener); },
    },
    selectPanel(id: string | null) { activePanelId = id; for (const listener of panelListeners) listener(); },
  };
  const nativeLeading = {
    registrant: 'dsh-sidebar', locale: 'sidebar',
    inject: { toggleSidebar: () => nativeCalls.push('sidebar'), startSession: () => nativeCalls.push('session') },
    component: (props: Record<string, unknown>) => require('react').createElement('host-controls', props),
  };
  const footerSlot = 'conversation.session.header.actions.subagent.footer';
  const nativeCatalog = {
    options: { id: 'subagent-catalog', order: 10 },
    children: { [footerSlot]: { kind: 'list', scope: 'session' } },
    locale: 'subagent', registrant: 'dsh-subagent',
    inject: () => ({}),
    component: () => null,
  };
  const nativeTeam = {
    options: { id: 'agent-team' }, locale: 'agent-team',
    store: { getSnapshot: () => ({}), subscribe: () => () => {} },
    inject: () => ({}), component: () => null,
  };
  const panelIconSlot = 'conversation.session.panel.activity.icon';
  const panelSectionSlot = 'conversation.session.panel.section';
  const nativePanelToggle = {
    options: { id: 'session-panel', order: -10 },
    children: { [panelIconSlot]: { kind: 'keyed', scope: 'session', inline: true } },
    locale: 'sessionPanel', registrant: 'dsh-session-panel',
    inject: () => ({}), component: () => null,
  };
  const nativePanelBody = {
    options: {},
    children: { [panelSectionSlot]: { kind: 'list', scope: 'session' } },
    locale: 'sessionPanel', registrant: 'dsh-session-panel',
    inject: () => ({}), component: () => null,
  };
  const nativePanelSection = {
    options: { id: 'environment', order: 0 }, locale: 'sessionPanel',
    inject: () => ({}), component: () => null,
  };
  let teamEntries = [nativeTeam];
  const slotListeners = new Map<string, Set<() => void>>();
  const registrations: { options: Record<string, any>; component: any }[] = [];
  const ctx: Record<string, unknown> = {
    locale: { getLocale: () => ({ active: 'en' }), subscribe: () => () => {} },
    effect: (work: () => unknown) => { const dispose = work(); if (typeof dispose === 'function') disposers.push(dispose as () => void); },
    inject: (services: string[], work: (child: unknown) => void) => {
      assert.deepEqual([...services], ['sidebarRight']);
      work({
        ...ctx,
        layout: layoutService,
        uiWorkspace: { openSession() {} },
        sidebarRight: {
          mounted: { getSnapshot: () => undefined, subscribe: () => () => {} },
          openResource() {}, openTab() {},
        },
      });
    },
    slots: {
      inject: (_name: string, work: () => unknown) => { const dispose = work(); if (typeof dispose === 'function') disposers.push(dispose as () => void); return dispose; },
      register: (options: { name: string }, component: typeof main) => {
        const entry = { options, component };
        registrations.push(entry);
        if (options.name === 'main') main = component;
        return () => { const index = registrations.indexOf(entry); if (index >= 0) registrations.splice(index, 1); };
      },
      entries: (name: string) => name === 'shell.leading' ? [nativeLeading]
        : name === 'conversation.session.header.actions' ? [nativeCatalog]
          : name === 'conversation.session.header.utilities' ? [nativePanelToggle]
            : name === 'conversation.chat.aside' ? [nativePanelBody]
              : name === panelSectionSlot ? [nativePanelSection]
                : name === footerSlot ? teamEntries : [],
      entriesOfSlot: () => [],
      subscribe: (name: string, listener: () => void) => {
        if (!slotListeners.has(name)) slotListeners.set(name, new Set());
        slotListeners.get(name)!.add(listener);
        return () => { slotListeners.get(name)!.delete(listener); };
      },
    },
    plugin: (child: { name?: string; apply: (ctx: unknown) => void }) => {
      if (child.name === 'dudu-sessions') child.apply({
        ...ctx,
        sessions: { list: { getSnapshot: () => sessionList }, refresh: () => refreshSessions(), retain: (id: string, options: unknown) => retainSession(id, options) },
        layout: layoutService,
        uiWorkspace: {
          openSession: (id: string) => { assert.ok(restored, 'cached history does not lift the archived-session gate'); opened.push(id); },
          pickDirectory: async () => { directoryPicks++; return '/work/picked'; },
        },
      });
    },
    modelDirectories: {},
  };
  try {
    plugin.apply(ctx);
    assert.ok(main, 'the panel registered a main page');
    assert.ok(registrations.some(({ options }) =>
      options.name === 'conversation.chat.turnTail' && options.id === 'dudu:conversation-videos'));
    const page = main();
    assert.equal(typeof page.type, 'function', 'with the interface built in, the panel shows it, not the old overview');
    assert.equal(typeof page.props.request, 'function', 'the interface posts through the shell\'s own request helper');
    assert.match(String((page.props as { logo?: string }).logo), /^data:image\/png;base64,/, 'and draws the mark the shell already carries');
    assert.equal(typeof page.props.actions?.openSession, 'function', 'and can open a session in DSH through the shell');
    assert.equal(await page.props.actions?.pickProjectDirectory?.(), '/work/picked', 'project creation uses the host directory picker');
    assert.equal(directoryPicks, 1);
    const requests: string[] = [];
    sandbox.fetch = async (path: string, options: { body: string }) => {
      assert.equal(path, '/api/dudu/issues/resume');
      assert.deepEqual(JSON.parse(options.body), { session: 'dsh:cached' });
      requests.push(path);
      restored = true;
      return { ok: true, json: async () => ({ outcome: 'no_op', sessionId: 'cached', workspaceId: 'workspace' }) };
    };
    await page.props.actions?.openSession?.({ sessionId: 'cached' });
    assert.equal(requests.length, 1);
    assert.deepEqual(opened, ['cached']);
    const expansion = page.props.actions!.sessionExpansion!;
    assert.equal(expansion.getSnapshot(), null, 'ordinary session opening never creates a return control');
    const sourceState = new Map<string, unknown>([['conversation', 'cached']]);
    expansion.capturePage(sourceState);
    await page.props.actions!.openSession!({ sessionId: 'cached' }, { returnToDudu: true });
    assert.equal(expansion.getSnapshot()?.sessionId, 'cached', 'the actual expansion action opts into the native return control');
    assert.equal(expansion.restore('cached'), true);
    assert.equal(activePanelId, 'dudu');
    assert.equal(expansion.takePage(), sourceState, 'the shell returns through the original panel without a home reset');
    sandbox.fetch = async () => ({ ok: true, json: async () => ({ outcome: 'error', message: 'Restore refused' }) });
    await assert.rejects(page.props.actions!.openSession!({ sessionId: 'cached' }), /Restore refused/);
    assert.deepEqual(opened, ['cached', 'cached'], 'a refused restore never opens a composer that cannot send');
    // Home is independent of DSH's initial catalog. A cold entry must await discovery, not
    // synchronously read/repair its complete native transcript before the first history page.
    const initialCatalog = Promise.withResolvers<void>();
    const history = Promise.withResolvers<void>();
    const stages: string[] = [];
    let refreshes = 0;
    let retains = 0;
    let previewOptions: unknown;
    let releases = 0;
    sessionList = { ids: [], byId: {} };
    refreshSessions = async () => {
      refreshes++;
      await initialCatalog.promise;
      sessionList = { ids: ['cold'], byId: { cold: { id: 'cold' } } };
    };
    const reference = { sessionId: 'cold', ready: history.promise, release: () => { releases++; } };
    retainSession = (id, options) => {
      assert.equal(id, 'cold');
      previewOptions = options;
      retains++;
      return reference;
    };
    sandbox.fetch = async (path: string) => { assert.fail(`Initial discovery must not synchronize native history: ${path}`); };
    const opening = page.props.actions!.retainSession!({ sessionId: 'cold' }, { onStage: (stage: string) => stages.push(stage) });
    assert.equal(refreshes, 1);
    assert.equal(retains, 0);
    initialCatalog.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(retains, 1);
    history.resolve();
    assert.equal(await opening, reference);
    assert.deepEqual(JSON.parse(JSON.stringify(previewOptions)), { source: 'duduIssuePreview', facets: { conversation: true } });
    assert.deepEqual(stages, ['catalog', 'history']);
    assert.equal(releases, 0);
    reference.release();
    assert.ok(styles.some((css) => css.includes('.dudu ')), 'the interface\'s stylesheet is injected');
    // shell.leading is single: the plugin must keep the host's component, injection and locale when composing Home with the native controls.
    const leading = registrations.find(({ options }) => options.name === 'shell.leading');
    assert.ok(leading);
    const nativeSlot = Object.keys(leading.options.children)[0];
    const cloned = registrations.find(({ options }) => options.name === nativeSlot);
    assert.ok(cloned);
    assert.equal(cloned.component, nativeLeading.component);
    assert.equal(cloned.options.inject, nativeLeading.inject);
    assert.equal(cloned.options.locale, nativeLeading.locale);
    const native = cloned.component(cloned.options.inject);
    const frame = leading.component({ renderSlot: (name: string) => { assert.equal(name, nativeSlot); return native; } });
    assert.equal(frame.props.children[0], native, 'Home composes with the host controls instead of discarding them');
    native.props.toggleSidebar();
    native.props.startSession();
    assert.deepEqual(nativeCalls, ['sidebar', 'session']);
    // The issue modal must retain the host's separate subagent catalog and pass its exact address to the host opener.
    const catalog = registrations.find(({ options }) => options.name === 'dudu.issue.header.actions' && options.id === 'subagent-catalog');
    assert.ok(catalog, 'the native subagent catalog is available in the retained conversation, as it is in the main conversation');
    assert.equal(catalog.options.inject, nativeCatalog.inject);
    assert.equal(catalog.options.locale, nativeCatalog.locale);
    assert.equal(catalog.options.registrant, nativeCatalog.registrant);
    const childrenOpened: unknown[] = [];
    let modalCloses = 0;
    const rendered: unknown[] = [];
    const action = catalog.component({
      sessionId: 'cached',
      openChild: (address: unknown) => childrenOpened.push(address),
      openChildAside: (address: unknown) => childrenOpened.push(address),
      onNavigate: () => modalCloses++,
      renderSlot: (...args: unknown[]) => rendered.push(args),
    });
    assert.equal(action.props.NativeAction, nativeCatalog.component);
    const childAddress = { parentSessionId: 'cached', childSessionId: 'native-child', mode: 'external' };
    action.props.openChild(childAddress);
    assert.deepEqual(childrenOpened, [childAddress]);
    assert.equal(childrenOpened[0], childAddress, 'preserve the host catalog address, including the native child mode');
    assert.equal(modalCloses, 1, 'opening a child leaves the modal so it does not cover the child conversation');
    action.props.openChildAside(childAddress);
    assert.equal(childrenOpened[1], childAddress, 'opening beside the conversation retains the exact host address too');
    assert.equal(modalCloses, 2);
    const privateFooter = Object.keys(catalog.options.children)[0];
    assert.notEqual(privateFooter, footerSlot, 'the clone cannot redeclare the host-owned child slot');
    assert.deepEqual(catalog.options.children[privateFooter], nativeCatalog.children[footerSlot]);
    const team = registrations.find(({ options }) => options.name === privateFooter && options.id === 'agent-team');
    assert.ok(team, 'the current Team board follows its host catalog into the issue conversation');
    assert.equal(team.options.inject, nativeTeam.inject);
    assert.equal(team.options.locale, nativeTeam.locale);
    assert.equal(team.options.store, nativeTeam.store);
    action.props.renderSlot(footerSlot, { sessionId: 'cached' });
    assert.deepEqual(rendered, [[privateFooter, { sessionId: 'cached' }]]);
    teamEntries = [];
    for (const listener of slotListeners.get(footerSlot) ?? []) listener();
    assert.ok(!registrations.includes(team), 'unloading the host footer also removes the issue copy');
    teamEntries = [nativeTeam];
    for (const listener of slotListeners.get(footerSlot) ?? []) listener();
    assert.equal(registrations.filter(({ options }) => options.name === privateFooter).length, 1, 'reloading the footer creates exactly one copy');
    // Hosts with the native session panel (DSH 0.3+) get the mirrored toggle + popover body in the right utilities slot without touching host-owned child slots.
    const panelEntry = registrations.find(({ options }) => options.name === 'dudu.issue.header.utilities' && options.id === 'dudu:session-panel');
    assert.ok(panelEntry, 'the session panel entry joins the issue header on hosts that declare the panel section slot');
    assert.equal(panelEntry.options.order, -10);
    assert.equal(panelEntry.options.locale, 'sessionPanel');
    const mirroredToggle = registrations.find(({ options }) => options.name === 'dudu.issue.panel.toggle' && options.id === 'session-panel');
    assert.ok(mirroredToggle);
    assert.equal(mirroredToggle.options.inject, nativePanelToggle.inject);
    assert.equal(mirroredToggle.options.locale, nativePanelToggle.locale);
    const privatePanelIcon = Object.keys(mirroredToggle.options.children)[0];
    assert.notEqual(privatePanelIcon, panelIconSlot);
    const mirroredBody = registrations.find(({ options }) => options.name === 'dudu.issue.panel.body');
    assert.ok(mirroredBody);
    assert.equal(mirroredBody.options.inject, nativePanelBody.inject);
    assert.equal(mirroredBody.options.locale, nativePanelBody.locale);
    const privatePanelSection = Object.keys(mirroredBody.options.children)[0];
    assert.notEqual(privatePanelSection, panelSectionSlot);
    assert.ok(registrations.some(({ options }) => options.name === privatePanelSection && options.id === 'environment'));
  } finally {
    for (const dispose of disposers) dispose();
  }
  assert.equal(slotListeners.get(footerSlot)?.size, 0, 'disposing the panel releases the child-slot subscription');
  assert.equal(slotListeners.get('conversation.session.header.utilities')?.size, 0, 'disposing releases the session-panel toggle subscription');
  assert.equal(slotListeners.get('conversation.chat.aside')?.size, 0, 'disposing releases the session-panel body subscription');
  assert.equal(slotListeners.get(panelSectionSlot)?.size, 0, 'disposing releases the session-panel section subscription');
});
