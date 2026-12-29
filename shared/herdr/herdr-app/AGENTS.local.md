# Herdr Harness (Local Setup)

This setup adds the **Harness** layout (`layouts/harness.json`) with **Sir RWA** as the primary coordinator in Herdr.

## Components
- **Layout**: `layouts/harness.json` (3 columns: Sidebar | Board / Live Worker Terminal | Coordinator Panel, frameless minimal UI).
- **Mods**:
  - `mods/harness-sidebar/`: Home header (`Harness`), Coordinator card (`Sir RWA`) with agent launcher (`agy`/`codex`/`opencode`, default `agy`), live Workers list (`N / 20`) + inline `+ New` spawner, and live `PROCESSES` list (agent-spawned & manual background processes) + inline `+ New` launcher.
  - `mods/harness-board/`: 5 tabs — `Inbox`, `Tasks` (local manual tasks), `Kanban`, `Stats`, and `Workers` (+ offline worker detail). Auto-refreshes via `watchFolder` on `~/.config/herdr-app/harness`.
  - `mods/harness-pane/`: Minimal Coordinator pane header without close button.
  - `mods/harness-worker-bar/`: Minimal header above the embedded live worker terminal (`←`, worker name, `Changes`, `×`).
  - `mods/harness-worker-history/`: Minimizable `HISTORY` panel with quick `Ask Sir RWA` input beneath the live worker terminal.
  - `mods/harness-worker-changes/`: Toggleable Git diff review panel scoped to the active worker's working directory.
- **Data & CLI**:
  - Persistent runtime state: `~/.config/herdr-app/harness/state.json`
  - CLI helper: `~/.config/herdr-app/harness/harness-cli.mjs` (symlinked to `~/.local/bin/herdr-harness`)
  - Coordinator prompt: `~/.config/herdr-app/harness/COORDINATOR_PROMPT.md`
- **`hc` Templates**:
  - `~/.config/herdr-core/templates/coordinator.md`
  - `~/.config/herdr-core/templates/worker.md`

## `herdr-harness` Commands
- `herdr-harness status` — show coordinator (`Sir RWA`), active workers, inbox, and kanban summary.
- `herdr-harness inbox list|add|update|answer|delete` — manage Inbox items and clickable options.
- `herdr-harness task list|add|update|delete` — manage local tasks and Kanban cards.
- `herdr-harness worker list|register|log|spawn|close` — manage workers (max 20).
- `herdr-harness process list|start|stop` — manage visible background processes (dev servers, watchers, long-running commands).
- `herdr-harness send-coordinator --message "..."` — send a message directly to the Coordinator terminal (`Sir RWA`).
- `herdr-harness stats` — compute real token usage from local Codex & Claude Code session logs.
