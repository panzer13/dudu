# DSH compatibility

The supported DSH ranges live in `host/dudu-plugin/package.json` under `engines.dsh`:

```json
"engines": { "dsh": "^0.3.0-rc.1 || ^0.4.0-rc.1" }
```

This admits DSH `0.3.0-rc.1` and later `0.3.x` releases, and `0.4.0-rc.1` and later `0.4.x` releases. DSH 0.2.x is no longer supported (owner, 2026-12-28), and `0.3.0-alpha.1` never was.

DSH checks this field when installing and loading the plugin. It takes precedence over DSH peer dependencies, so a matching `@deepseek-ai/dsh` peer does not expand the declared range. Avoid a bare minimum such as `>=0.3.0-rc.1`: that range also admits every later major version. Use a union of bounded ranges when compatibility has a gap.

The declaration is the installer and loader's compatibility gate, not a claim that every version in either range has been exercised end to end. Keep the range and this badge in sync when the supported DSH versions change.

## DSH 0.4

What DSH 0.4 changed under the plugin, and how the plugin serves both sides:

| DSH 0.3 | DSH 0.4 | In the plugin |
| --- | --- | --- |
| `workspace.path` | The folder belongs to the workspace's environment: `workspaceRegistry.environments.mainDirectory(workspace.defaultEnvironmentId)`. Several workspaces may share a folder. | `dshWorkspacePath` in `host/dudu-plugin/dsh-compat.mjs` |
| Remote `session/page`, also answered as `session/events` | `session/events` only | The plugin asks for `session/events`. The page allowlist has both names, because DSH 0.3's own page asks for `session/page` |
| Remote `session/search` | The stream `session/searchStream` | `createTypertRpcAdapter` |
| `agents.createFromData(data, { mode: 'restore' })` | Refused with `AGENT_INVALID_OPTIONS`; data that holds events is started with `mode: 'create'` | `host/assistant/home/source-collector.mjs` |

For the search and the collector the old call is tried first, and the new one is used once DSH says that the old one does not exist.

The session panel's component calls the ref that `createProbeRef` returns from its own callback since 0.4, so `SessionPanelPopover` (`host/dudu-plugin/ui/lib/session-header.jsx`) has to return a function: with `null` the panel failed to draw and its popover was an empty line.

## Archiving the conversation under Dudu's page

While Dudu's page is open, DSH's main view still holds the conversation it showed last. When that conversation is archived, DSH empties its main view and calls `layout.selectPanel(null)`, which leaves Dudu's page for DSH's start page. DSH has done this since 0.2.2 at the latest. Deleting an issue archives its conversation, so it could take the owner off the page. `keepPageWhenArchived` (`host/dudu-plugin/ui/lib/keep-page.js`) selects Dudu's page again in that one case. `tests/keep-page.test.ts` holds the rule, and it was run against the navigation code of DSH 0.3.0-rc.1 and 0.4.0-rc.1 (2026-12-28).
