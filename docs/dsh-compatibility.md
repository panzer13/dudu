# DSH compatibility

The supported DSH ranges live in `host/dudu-plugin/package.json` under `engines.dsh`:

```json
"engines": { "dsh": "^0.2.1-alpha.3 || ^0.3.0-rc.1" }
```

This admits DSH `0.2.1-alpha.3` and later `0.2.x` releases, plus `0.3.0-rc.1` and later `0.3.x` releases, including `0.3.0-rc.2`, `0.3.0`, and `0.3.1`. It deliberately excludes the incompatible DSH `0.3.0-alpha.1` and earlier releases of the `0.3.0` prerelease line.

DSH checks this field when installing and loading the plugin. It takes precedence over DSH peer dependencies, so a matching `@deepseek-ai/dsh` peer does not expand the declared range. Avoid a bare minimum such as `>=0.2.1-alpha.3`: that range also admits every later major version. Use a union of bounded ranges when compatibility has a gap.

The declaration is the installer and loader's compatibility gate, not a claim that every version in either range has been exercised end to end. Keep the range and this badge in sync when the supported DSH versions change.
