# @corpforge/ui

Published static assets for the CorpForge board UI.

## What gets published

The npm package contains the production build under `dist/`. It does not ship the UI source tree or workspace-only dependencies.

## Storybook

Storybook config, stories, and fixtures live under `ui/storybook/`.

```sh
pnpm --filter @corpforge/ui storybook
pnpm --filter @corpforge/ui build-storybook
```

## Typical use

Install the package, then serve or copy the built files from `node_modules/@corpforge/ui/dist`.

## Editor dependency identity

Keep the root and workspace overrides for `@codemirror/state`,
`@codemirror/view`, and `@lezer/common` aligned. CodeMirror requires shared
extension identity, while Lezer parsers and syntax highlighters require shared
`NodeProp` IDs. Multiple Lezer copies can crash code-block highlighting with
`tags is not iterable`. `src/lib/codemirror-single-instance.test.ts` checks the
installed dependency graph and highlights sample code through the editor's real
language dependencies. When you change
these overrides, commit the updated `pnpm-lock.yaml` in the same pull request.
