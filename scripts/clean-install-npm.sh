#!/bin/bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PC_INSTALL_DRIVER="${PC_INSTALL_DRIVER:-source}"

PC_TEST_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/corpforge-clean-install.XXXXXX")"
PC_HOME="$PC_TEST_ROOT/home"
PC_CACHE="$PC_TEST_ROOT/npm-cache"
mkdir -p "$PC_HOME" "$PC_CACHE"
trap 'rm -rf "$PC_TEST_ROOT"' EXIT

export HOME="$PC_HOME"
export CORPFORGE_HOME="$PC_HOME/.corpforge"
export npm_config_cache="$PC_CACHE"
export npm_config_userconfig="$PC_HOME/.npmrc"
export PATH="$PC_HOME/.local/bin:$PATH"

if [ "$PC_INSTALL_DRIVER" = "published" ]; then
  (cd "$PC_TEST_ROOT" && npx --yes --registry https://registry.npmjs.org corpforge install)
else
  (cd "$REPO_ROOT" && pnpm corpforge install --yes)
fi

test -x "$PC_HOME/.local/bin/corpforge"
test -L "$CORPFORGE_HOME/cli/current"
test -f "$CORPFORGE_HOME/cli/install.json"
corpforge --version

mkdir -p "$CORPFORGE_HOME/instances/default"
touch "$CORPFORGE_HOME/instances/default/user-data-marker"
(cd "$REPO_ROOT" && pnpm corpforge uninstall)

test ! -e "$CORPFORGE_HOME/cli"
test ! -e "$PC_HOME/.local/bin/corpforge"
test -f "$CORPFORGE_HOME/instances/default/user-data-marker"
