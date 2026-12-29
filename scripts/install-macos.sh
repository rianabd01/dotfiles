#!/usr/bin/env bash
# install-macos.sh
# Install dotfiles and Herdr harness on macOS

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DOTFILES_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
CONFIG_DIR="${XDG_CONFIG_HOME:-${HOME}/.config}"

mkdir -p "${CONFIG_DIR}"

# 1. Alacritty
echo "[1/3] Linking Alacritty..."
mkdir -p "${CONFIG_DIR}/alacritty"
ln -sfn "${DOTFILES_DIR}/shared/alacritty/alacritty.toml" "${CONFIG_DIR}/alacritty/alacritty.toml"

# 2. Zed
echo "[2/3] Linking Zed..."
mkdir -p "${CONFIG_DIR}/zed"
ln -sfn "${DOTFILES_DIR}/shared/zed/settings.json" "${CONFIG_DIR}/zed/settings.json"
ln -sfn "${DOTFILES_DIR}/shared/zed/AGENTS.md" "${CONFIG_DIR}/zed/AGENTS.md"

# 3. Herdr Harness
echo "[3/3] Installing Herdr Harness..."
HERDR_APP_SRC="${DOTFILES_DIR}/shared/herdr/herdr-app"
HERDR_CORE_SRC="${DOTFILES_DIR}/shared/herdr/herdr-core"
HERDR_APP_DST="${CONFIG_DIR}/herdr-app"
HERDR_CORE_DST="${CONFIG_DIR}/herdr-core"

mkdir -p "${HERDR_APP_DST}/harness/worker-rules" "${HERDR_APP_DST}/layouts" "${HERDR_APP_DST}/mods" "${HERDR_CORE_DST}/templates" "${HOME}/.local/bin"

cp "${HERDR_APP_SRC}/AGENTS.local.md" "${HERDR_APP_DST}/AGENTS.local.md"
cp "${HERDR_APP_SRC}/harness/COORDINATOR_PROMPT.md" "${HERDR_APP_DST}/harness/COORDINATOR_PROMPT.md"
cp "${HERDR_APP_SRC}/harness/worker-rules/AGENTS.md" "${HERDR_APP_DST}/harness/worker-rules/AGENTS.md"
cp "${HERDR_APP_SRC}/harness/harness-cli.mjs" "${HERDR_APP_DST}/harness/harness-cli.mjs"
chmod +x "${HERDR_APP_DST}/harness/harness-cli.mjs"
ln -sfn "${HERDR_APP_DST}/harness/harness-cli.mjs" "${HOME}/.local/bin/herdr-harness"

cp "${HERDR_APP_SRC}/layouts/harness.json" "${HERDR_APP_DST}/layouts/harness.json"
cp "${HERDR_APP_SRC}/layouts/harness.svg" "${HERDR_APP_DST}/layouts/harness.svg"

for mod_dir in "${HERDR_APP_SRC}/mods"/harness-*; do
  [ -d "${mod_dir}" ] || continue
  mod_name="$(basename "${mod_dir}")"
  mkdir -p "${HERDR_APP_DST}/mods/${mod_name}"
  cp -R "${mod_dir}/." "${HERDR_APP_DST}/mods/${mod_name}/"
done

cp "${HERDR_CORE_SRC}/templates/coordinator.md" "${HERDR_CORE_DST}/templates/coordinator.md"
cp "${HERDR_CORE_SRC}/templates/worker.md" "${HERDR_CORE_DST}/templates/worker.md"

echo "Done! Installed configs and linked ~/.local/bin/herdr-harness."
