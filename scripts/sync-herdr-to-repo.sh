#!/usr/bin/env bash
# sync-herdr-to-repo.sh
# Sync local Herdr harness setup into shared/herdr/ without runtime state or generated files.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DOTFILES_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
CONFIG_DIR="${XDG_CONFIG_HOME:-${HOME}/.config}"

HERDR_APP_SRC="${CONFIG_DIR}/herdr-app"
HERDR_CORE_SRC="${CONFIG_DIR}/herdr-core"
HERDR_APP_DST="${DOTFILES_DIR}/shared/herdr/herdr-app"
HERDR_CORE_DST="${DOTFILES_DIR}/shared/herdr/herdr-core"

rm -rf "${HERDR_APP_DST}" "${HERDR_CORE_DST}"
mkdir -p "${HERDR_APP_DST}/harness/worker-rules" "${HERDR_APP_DST}/layouts" "${HERDR_APP_DST}/mods" "${HERDR_CORE_DST}/templates"

cp "${HERDR_APP_SRC}/AGENTS.local.md" "${HERDR_APP_DST}/AGENTS.local.md"
cp "${HERDR_APP_SRC}/harness/COORDINATOR_PROMPT.md" "${HERDR_APP_DST}/harness/COORDINATOR_PROMPT.md"
cp "${HERDR_APP_SRC}/harness/worker-rules/AGENTS.md" "${HERDR_APP_DST}/harness/worker-rules/AGENTS.md"
cp "${HERDR_APP_SRC}/harness/harness-cli.mjs" "${HERDR_APP_DST}/harness/harness-cli.mjs"
chmod +x "${HERDR_APP_DST}/harness/harness-cli.mjs"

cp "${HERDR_APP_SRC}/layouts/harness.svg" "${HERDR_APP_DST}/layouts/harness.svg"

python3 - "${HERDR_APP_SRC}/layouts/harness.json" "${HERDR_APP_DST}/layouts/harness.json" <<'PY'
import json, sys

src, dst = sys.argv[1], sys.argv[2]
with open(src, "r", encoding="utf-8") as f:
    tree = json.load(f)

def walk(node):
    if not isinstance(node, dict):
        return
    nid = node.get("id")
    if nid == "center-stack":
        node["active"] = "board"
    elif nid == "worker-live-term":
        node["content"] = {"mod": "harness-worker-bar", "props": {"placeholder": True}}
    elif nid == "worker-changes":
        node["hidden"] = True
    for ch in node.get("children", []):
        walk(ch)

walk(tree)
with open(dst, "w", encoding="utf-8") as f:
    json.dump(tree, f, indent=2)
    f.write("\n")
PY

for mod_dir in "${HERDR_APP_SRC}/mods"/harness-*; do
  [ -d "${mod_dir}" ] || continue
  mod_name="$(basename "${mod_dir}")"
  mkdir -p "${HERDR_APP_DST}/mods/${mod_name}"
  for file in "${mod_dir}"/*; do
    [ -f "${file}" ] || continue
    base="$(basename "${file}")"
    case "${base}" in
      mod.json|main.js|*.svg)
        cp "${file}" "${HERDR_APP_DST}/mods/${mod_name}/${base}"
        ;;
    esac
  done
done

cp "${HERDR_CORE_SRC}/templates/coordinator.md" "${HERDR_CORE_DST}/templates/coordinator.md"
cp "${HERDR_CORE_SRC}/templates/worker.md" "${HERDR_CORE_DST}/templates/worker.md"

echo "✓ Synced Herdr harness to ${DOTFILES_DIR}/shared/herdr/"
