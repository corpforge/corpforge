# @corpforge/create-corpforge-plugin

Scaffolding tool for creating new CorpForge plugins.

```bash
npx @corpforge/create-corpforge-plugin my-plugin
```

Or with options:

```bash
npx @corpforge/create-corpforge-plugin @acme/my-plugin \
  --template connector \
  --category connector \
  --display-name "Acme Connector" \
  --description "Syncs Acme data into CorpForge" \
  --author "Acme Inc"
```

Supported templates: `default`, `connector`, `workspace`  
Supported categories: `connector`, `workspace`, `automation`, `ui`

Generates:
- typed manifest + worker entrypoint
- example UI widget using the supported `@corpforge/plugin-sdk/ui` hooks
- test file using `@corpforge/plugin-sdk/testing`
- `esbuild` and `rollup` config files using SDK bundler presets
- dev server script for hot-reload (`corpforge-plugin-dev-server`)

The scaffold starts with plain React elements so the generated plugin stays minimal. For Corpforge-native controls, import shared host components such as `MarkdownEditor`, `FileTree`, `AssigneePicker`, and `ProjectPicker` from `@corpforge/plugin-sdk/ui`.

Inside this repo, the generated package uses `@corpforge/plugin-sdk` via `workspace:*`.

Outside this repo, the scaffold snapshots `@corpforge/plugin-sdk` from your local CorpForge checkout into a `.corpforge-sdk/` tarball and points the generated package at that local file by default. You can override the SDK source explicitly:

```bash
node packages/plugins/create-corpforge-plugin/dist/bin.js @acme/my-plugin \
  --output /absolute/path/to/plugins \
  --sdk-path /absolute/path/to/corpforge/packages/plugins/sdk
```

That gives you an outside-repo local development path before the SDK is published to npm.

## Workflow after scaffolding

```bash
cd my-plugin
pnpm install
pnpm dev       # watch worker + manifest + ui bundles
pnpm dev:ui    # local UI preview server with hot-reload events
pnpm test
```
