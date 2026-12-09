# Plugin Authoring Smoke Example

A CorpForge plugin

## Development

```bash
pnpm install
pnpm dev            # watch builds
pnpm dev:ui         # local dev server with hot-reload events
pnpm test
```

## Install Into CorpForge

```bash
npx corpforge plugin install ./
```

## Build Options

- `pnpm build` uses esbuild presets from `@corpforge/plugin-sdk/bundlers`.
- `pnpm build:rollup` uses rollup presets from the same SDK.
