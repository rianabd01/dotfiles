# dotfiles

Cross-platform configs for Alacritty, Zed, and Herdr.

## Structure

```text
shared/
├── alacritty/   # Alacritty theme & icons
├── herdr/       # Herdr harness layout, mods, CLI, and templates
└── zed/         # Zed settings & AGENTS.md
scripts/
├── install-macos.sh
├── install-linux.sh
├── install-windows.ps1
├── sync-herdr-to-repo.sh
└── sync-to-repo.ps1
```

## Install

```bash
# macOS (Alacritty, Zed, Herdr harness + ~/.local/bin/herdr-harness)
bash ~/dotfiles/scripts/install-macos.sh

# Linux
bash ~/dotfiles/scripts/install-linux.sh

# Windows
powershell -ExecutionPolicy Bypass -File "$HOME\dotfiles\scripts\install-windows.ps1"
```

## Sync

```bash
# macOS (Herdr harness)
bash ~/dotfiles/scripts/sync-herdr-to-repo.sh && git -C ~/dotfiles add . && git -C ~/dotfiles commit -m "update herdr harness" && git -C ~/dotfiles push

# Windows (Alacritty & Zed)
powershell -ExecutionPolicy Bypass -File "$HOME\dotfiles\scripts\sync-to-repo.ps1"
```
