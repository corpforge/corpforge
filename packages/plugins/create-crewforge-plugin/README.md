# @crewforge/create-crewforge-plugin

Scaffolding tool for creating new Crewforge plugins.

```bash
npx @crewforge/create-crewforge-plugin my-plugin
```

Or with options:

```bash
npx @crewforge/create-crewforge-plugin @acme/my-plugin \
  --template connector \
  --category connector \
  --display-name "Acme Connector" \
  --description "Syncs Acme data into Crewforge" \
  --author "Acme Inc"
```

Supported templates: `default`, `connector`, `workspace`  
Supported categories: `connector`, `workspace`, `automation`, `ui`

Generates:
- typed manifest + worker entrypoint
- example UI widget using the supported `@crewforge/plugin-sdk/ui` hooks
- test file using `@crewforge/plugin-sdk/testing`
- `esbuild` and `rollup` config files using SDK bundler presets
- dev server script for hot-reload (`crewforge-plugin-dev-server`)

The scaffold starts with plain React elements so the generated plugin stays minimal. For Crewforge-native controls, import shared host components such as `MarkdownEditor`, `FileTree`, `AssigneePicker`, and `ProjectPicker` from `@crewforge/plugin-sdk/ui`.

Inside this repo, the generated package uses `@crewforge/plugin-sdk` via `workspace:*`.

Outside this repo, the scaffold snapshots `@crewforge/plugin-sdk` from your local Crewforge checkout into a `.crewforge-sdk/` tarball and points the generated package at that local file by default. You can override the SDK source explicitly:

```bash
node packages/plugins/create-crewforge-plugin/dist/bin.js @acme/my-plugin \
  --output /absolute/path/to/plugins \
  --sdk-path /absolute/path/to/crewforge/packages/plugins/sdk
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
