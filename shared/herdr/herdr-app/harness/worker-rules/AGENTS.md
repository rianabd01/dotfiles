# Herdr Harness Worker Rule

You are running as a worker inside Herdr Harness.

- **Do NOT** launch long-running processes (`pnpm dev`, `npm run dev`, `next dev`, `vite`, `uvicorn`, `go run`, watchers, tunnels, databases, etc.) using your internal background task runner, `IsDaemon: true`, or shell `&` / `nohup`.
- **Always** launch long-running processes via Herdr Harness so they appear explicitly in the sidebar's `PROCESSES` panel:
  ```sh
  herdr-harness process start --name "<short-name>" --cwd "<abs-dir>" --cmd "<command>"
  ```
- Inspect logs with `hc read --lines 60 <name>` and stop them with `herdr-harness process stop --name "<name>"`.
- Short one-off commands (builds, tests, lint, `curl`, `git`, `ls`, file checks) still run normally in your command tool.
