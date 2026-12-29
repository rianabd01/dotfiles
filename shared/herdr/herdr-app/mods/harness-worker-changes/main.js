// Toggleable Git Changes & Diff review panel scoped to the active worker's cwd.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import {
  exec,
  theme,
  shared,
  setShared,
  layout,
  terminals,
  home,
  settings,
  checking,
  watchFolder,
  readTextFile,
  notify,
} from "herdr";

const READ = [
  "--no-optional-locks",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "diff.autoRefreshIndex=false",
];

function findNode(node, id) {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return node;
  for (const ch of node.children ?? []) {
    const f = findNode(ch, id);
    if (f) return f;
  }
  return null;
}

function parseDiffLines(text) {
  const lines = String(text || "").split("\n");
  let oldNum = 0;
  let newNum = 0;
  const rows = [];
  for (const line of lines) {
    if (
      line.startsWith("diff --git") ||
      line.startsWith("index ") ||
      line.startsWith("--- ") ||
      line.startsWith("+++ ")
    ) {
      continue;
    }
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
    if (hunk) {
      oldNum = Number(hunk[1]);
      newNum = Number(hunk[2]);
      rows.push({ kind: "@", num: "", text: line });
      continue;
    }
    if (line.startsWith("+")) {
      rows.push({ kind: "+", num: String(newNum++), text: line.slice(1) || " " });
    } else if (line.startsWith("-")) {
      rows.push({ kind: "-", num: String(oldNum++), text: line.slice(1) || " " });
    } else if (line.startsWith(" ")) {
      oldNum++;
      rows.push({ kind: " ", num: String(newNum++), text: line.slice(1) || " " });
    } else if (line) {
      rows.push({ kind: "", num: "", text: line });
    }
  }
  return rows;
}

export default class HarnessWorkerChanges extends View {
  init(_props, cx) {
    this.workerName = null;
    this.workerAddr = null;
    this.cwd = null;
    this.repoRoot = null;
    this.branch = "";
    this.isGit = null;
    this.files = [];
    this.selectedFile = null;
    this.diffRows = [];
    this.loading = false;
    this.loadingDiff = false;
    this.initializing = false;
    this.confirmRevert = null;
    this.watch = null;
    this.watchedRoot = null;
    this.lastCount = null;
    this.workersMeta = {};

    if (checking()) return;

    this.refresh(cx);
  }

  async close() {
    try {
      this.watch?.cancel?.();
    } catch {
      // ignore
    }
  }

  resolveWorker() {
    const treeTerm = findNode(layout(), "worker-live-term")?.content?.terminal || null;
    const addr = shared("harness.activeWorkerAddr") || treeTerm || null;
    const term = addr ? terminals().find((x) => x.address === addr) : null;
    const name =
      shared("harness.selectedWorker") ||
      term?.name ||
      (addr ? Object.keys(this.workersMeta).find((k) => this.workersMeta[k]?.address === addr) : null) ||
      addr ||
      "worker";
    const meta = (name && this.workersMeta[name]) || null;
    const cwd = term?.cwd || meta?.cwd || null;
    return { name, addr, cwd };
  }

  publishCount(count) {
    if (this.lastCount !== count) {
      this.lastCount = count;
      setShared("harness.changesCount", count);
    }
  }

  startWatch(root, cx) {
    if (!root || this.watchedRoot === root) return;
    try {
      this.watch?.cancel?.();
    } catch {
      // ignore
    }
    this.watchedRoot = root;
    cx.spawn(async (cx2) => {
      for (;;) {
        if (this.watchedRoot !== root) break;
        try {
          this.watch = watchFolder(root);
          const changed = await this.watch;
          if (!changed || !changed.length || this.watchedRoot !== root) break;
          await this.scanRepo(cx2, false);
        } catch {
          break;
        }
      }
    });
  }

  async loadMeta() {
    try {
      const raw = await readTextFile(home() + "/.config/herdr-app/harness/state.json");
      if (raw) {
        const parsed = JSON.parse(raw);
        this.workersMeta = parsed.workers && typeof parsed.workers === "object" ? parsed.workers : {};
      }
    } catch {
      // ignore
    }
  }

  async scanRepo(cx, forceReset = false) {
    if (this.loading) return;
    this.loading = true;
    try {
      await this.loadMeta();
      const { name, addr, cwd } = this.resolveWorker();
      this.workerName = name;
      this.workerAddr = addr;
      if (cwd !== this.cwd || forceReset) {
        this.cwd = cwd;
        this.selectedFile = null;
        this.diffRows = [];
        this.confirmRevert = null;
      }
      if (!cwd) {
        this.isGit = false;
        this.repoRoot = null;
        this.files = [];
        this.publishCount(0);
        return;
      }

      const top = await exec("git", [...READ, "rev-parse", "--show-toplevel"], {
        cwd,
        timeout: 8000,
      });
      if (top.code !== 0 || !top.stdout.trim()) {
        this.isGit = false;
        this.repoRoot = null;
        this.branch = "";
        this.files = [];
        this.publishCount(0);
        return;
      }

      const root = top.stdout.trim();
      this.isGit = true;
      this.repoRoot = root;
      this.startWatch(root, cx);

      const [brRes, stRes, nsRes, nscRes] = await Promise.all([
        exec("git", [...READ, "branch", "--show-current"], { cwd: root, timeout: 8000 }),
        exec("git", [...READ, "status", "--porcelain=v1", "-unormal"], { cwd: root, timeout: 10000 }),
        exec("git", [...READ, "diff", "--numstat"], { cwd: root, timeout: 10000 }),
        exec("git", [...READ, "diff", "--cached", "--numstat"], { cwd: root, timeout: 10000 }),
      ]);

      this.branch = (brRes.stdout || "").trim();

      const stats = new Map();
      for (const raw of [nsRes.stdout || "", nscRes.stdout || ""]) {
        for (const line of raw.split("\n")) {
          if (!line.trim()) continue;
          const parts = line.split("\t");
          if (parts.length < 3) continue;
          const add = Number(parts[0]) || 0;
          const del = Number(parts[1]) || 0;
          const fpath = parts.slice(2).join("\t");
          const prev = stats.get(fpath) || { add: 0, del: 0 };
          stats.set(fpath, { add: prev.add + add, del: prev.del + del });
        }
      }

      const list = [];
      for (const line of (stRes.stdout || "").split("\n")) {
        if (!line || line.length < 4) continue;
        const xy = line.slice(0, 2);
        let file = line.slice(3).trim();
        if (file.includes(" -> ")) file = file.split(" -> ").pop();
        if (file.startsWith('"') && file.endsWith('"')) file = file.slice(1, -1);
        const untracked = xy === "??";
        let code = "M";
        if (untracked) code = "??";
        else if (xy.includes("D")) code = "D";
        else if (xy.includes("A")) code = "A";
        const isDir = file.endsWith("/");
        const st = stats.get(file) || { add: 0, del: 0 };
        list.push({ path: file, code, untracked, isDir, add: st.add, del: st.del });
      }

      this.files = list;
      this.publishCount(list.length);

      if (this.selectedFile && !list.some((f) => f.path === this.selectedFile)) {
        this.selectedFile = null;
        this.diffRows = [];
        this.confirmRevert = null;
      } else if (this.selectedFile) {
        const cur = list.find((f) => f.path === this.selectedFile);
        if (cur) await this.fetchDiff(cur);
      }
    } catch {
      this.isGit = false;
      this.files = [];
      this.publishCount(0);
    } finally {
      this.loading = false;
      cx.notify();
    }
  }

  refresh(cx) {
    cx.spawn(async (cx2) => {
      await this.scanRepo(cx2, false);
    });
  }

  async fetchDiff(file) {
    if (!this.repoRoot || !file) return;
    this.loadingDiff = true;
    try {
      if (file.isDir) {
        this.diffRows = [{ kind: "", num: "", text: "(untracked directory)" }];
        return;
      }
      if (file.untracked) {
        const full = `${this.repoRoot}/${file.path}`;
        const text = await readTextFile(full);
        if (text === null) {
          this.diffRows = [{ kind: "", num: "", text: "(binary or unreadable file)" }];
        } else {
          const allLines = text.split("\n");
          const capped = allLines.slice(0, 400);
          this.diffRows = capped.map((l, i) => ({
            kind: "+",
            num: String(i + 1),
            text: l || " ",
          }));
          if (allLines.length > 400) {
            this.diffRows.push({
              kind: "@",
              num: "",
              text: `... (${allLines.length - 400} more lines truncated)`,
            });
          }
        }
        return;
      }

      let res = await exec("git", [...READ, "diff", "--no-color", "--", file.path], {
        cwd: this.repoRoot,
        timeout: 10000,
      });
      let out = res.stdout || "";
      if (!out.trim()) {
        res = await exec("git", [...READ, "diff", "--cached", "--no-color", "--", file.path], {
          cwd: this.repoRoot,
          timeout: 10000,
        });
        out = res.stdout || "";
      }
      const allRows = parseDiffLines(out);
      const cappedRows = allRows.slice(0, 400);
      if (allRows.length > 400) {
        cappedRows.push({
          kind: "@",
          num: "",
          text: `... (${allRows.length - 400} more lines truncated)`,
        });
      }
      this.diffRows = cappedRows.length ? cappedRows : [{ kind: "", num: "", text: "(no text diff)" }];
    } catch {
      this.diffRows = [{ kind: "", num: "", text: "(failed to load diff)" }];
    } finally {
      this.loadingDiff = false;
    }
  }

  selectFile(cx, file) {
    this.selectedFile = file.path;
    this.confirmRevert = null;
    this.diffRows = [];
    cx.notify();
    cx.spawn(async (cx2) => {
      await this.fetchDiff(file);
      cx2.notify();
    });
  }

  initGit(cx) {
    if (!this.cwd || this.initializing) return;
    this.initializing = true;
    cx.notify();
    cx.spawn(async (cx2) => {
      try {
        const res = await exec("git", ["init"], { cwd: this.cwd, timeout: 10000 });
        if (res.code === 0) {
          notify({ title: "Git repo initialized", body: this.cwd, level: "success" });
          await this.scanRepo(cx2, true);
        } else {
          notify({
            title: "git init failed",
            body: (res.stderr || res.stdout || "").slice(0, 160),
            level: "error",
          });
        }
      } catch (err) {
        notify({ title: "git init failed", body: String(err), level: "error" });
      } finally {
        this.initializing = false;
        cx2.notify();
      }
    });
  }

  revertFile(cx, file) {
    if (!this.repoRoot || !file) return;
    cx.spawn(async (cx2) => {
      try {
        if (file.isDir) {
        this.diffRows = [{ kind: "", num: "", text: "(untracked directory)" }];
        return;
      }
      if (file.untracked) {
          const full = `${this.repoRoot}/${file.path}`;
          const res = await exec("rm", ["--", full], { timeout: 10000 });
          if (res.code !== 0) throw new Error(res.stderr || "rm failed");
          notify({ title: "File deleted", body: file.path, level: "info" });
        } else {
          let res = await exec(
            "git",
            ["restore", "--staged", "--worktree", "--", file.path],
            { cwd: this.repoRoot, timeout: 10000 }
          );
          if (res.code !== 0) {
            res = await exec("git", ["checkout", "--", file.path], {
              cwd: this.repoRoot,
              timeout: 10000,
            });
          }
          if (res.code !== 0) throw new Error(res.stderr || "git restore failed");
          notify({ title: "Changes reverted", body: file.path, level: "info" });
        }
        this.confirmRevert = null;
        this.selectedFile = null;
        this.diffRows = [];
        await this.scanRepo(cx2, false);
      } catch (err) {
        notify({ title: "Revert failed", body: String(err), level: "error" });
      }
      cx2.notify();
    });
  }

  askReview(cx, file) {
    const msg = `Please review the changes in "${file.path}" on worker "${this.workerName || "worker"}" (${this.repoRoot || this.cwd}).`;
    cx.spawn(async (cx2) => {
      try {
        const res = await exec("herdr-harness", ["send-coordinator", "--message", msg], {
          timeout: 20000,
        });
        const parsed = res.stdout ? JSON.parse(res.stdout) : {};
        if (parsed.ok) {
          notify({ title: "Review request sent", body: file.path, level: "success" });
        } else {
          notify({
            title: "Sir RWA is offline",
            body: parsed.error || "Start Sir RWA from the sidebar first.",
            level: "warning",
          });
        }
      } catch (err) {
        notify({ title: "Failed to send", body: String(err), level: "error" });
      }
      cx2.notify();
    });
  }

  btn(t, id, label, onClick, opts = {}) {
    const primary = Boolean(opts.primary);
    const danger = Boolean(opts.danger);
    const dangerOutline = Boolean(opts.dangerOutline);
    return h_flex()
      .id(id)
      .h(opts.h || 24)
      .px(4)
      .flex_none()
      .items_center()
      .justify_center()
      .text_size(opts.textSize || 11.2)
      .when(primary || danger, (el) => el.font_semibold())
      .when(!primary && !danger, (el) => el.font_medium())
      .text_color(
        primary
          ? t.accent
          : danger || dangerOutline
          ? t.blocked
          : t.muted
      )
      .cursor_pointer()
      .hover((s) =>
        primary || danger || dangerOutline
          ? s.opacity(0.8)
          : s.text_color(t.foreground)
      )
      .on_click(onClick)
      .child(label);
  }

  render(cx) {
    const t = theme();
    const termFont = String(settings()?.font_family || "JetBrains Mono");
    const { addr, cwd } = this.resolveWorker();
    if (!checking() && (addr !== this.workerAddr || (cwd && cwd !== this.cwd)) && !this.loading) {
      this.refresh(cx);
    }

    const activeFile = this.files.find((f) => f.path === this.selectedFile) || null;
    const codeColor = (code) =>
      code === "A" || code === "??" ? t.done : code === "D" ? t.blocked : t.working;

    return v_flex()
      .id("harness-worker-changes")
      .size_full()
      .min_w(0)
      .min_h(0)
      .bg(t.surface)
      .text_color(t.foreground)
      // Header
      .child(
        h_flex()
          .flex_none()
          .h(36)
          .px(10)
          .gap(8)
          .items_center()
          .justify_between()
          .bg(t.chrome)
          .border_b(1)
          .border_color(t.border)
          .child(
            h_flex()
              .gap(6)
              .items_center()
              .min_w(0)
              .child(div().text_size(11.5).font_semibold().text_color(t.foreground).child("Changes"))
              .when(Boolean(this.branch), (el) =>
                el.child(
                  div()
                    .px(5)
                    .h(17)
                    .flex()
                    .items_center()
                    .rounded(3)
                    .bg(t.surface)
                    .text_size(10)
                    .text_color(t.dim)
                    .truncate()
                    .child(this.branch)
                )
              )
          )
          .child(
            h_flex()
              .id("harness-wc-refresh")
              .size(24)
              .flex_none()
              .items_center()
              .justify_center()
              .text_color(t.dim)
              .cursor_pointer()
              .hover((s) => s.text_color(t.foreground))
              .tooltip("Refresh")
              .on_click((_e, cx2) => this.refresh(cx2))
              .child(
                svg("mods/harness-worker-bar/refresh.svg")
                  .size(13)
                  .when(this.loading, (el) => el.spin(900))
              )
          )
      )
      // Non-git state
      .when(this.isGit === false, (el) =>
        el.child(
          v_flex()
            .flex_1()
            .p(16)
            .gap(8)
            .items_center()
            .justify_center()
            .child(
              div()
                .text_size(12.2)
                .font_semibold()
                .text_color(t.foreground)
                .child("This folder is not a Git repository yet")
            )
            .when(Boolean(this.cwd), (e2) =>
              e2.child(
                div()
                  .text_size(11)
                  .text_color(t.dim)
                  .truncate()
                  .child(this.cwd)
              )
            )
            .when(Boolean(this.cwd), (e2) =>
              e2.child(
                this.btn(
                  t,
                  "harness-wc-git-init",
                  this.initializing ? "Initializing..." : "git init",
                  (_e, cx2) => this.initGit(cx2),
                  { primary: true, h: 26, px: 12, textSize: 11.2 }
                )
              )
            )
        )
      )
      // Git repo state
      .when(this.isGit === true, (el) =>
        el
          // File list
          .child(
            v_flex()
              .id("harness-wc-files")
              .flex_none()
              .max_h(170)
              .p(6)
              .gap(2)
              .border_b(1)
              .border_color(t.border)
              .overflow_y_scrollbar()
              .when(this.files.length === 0, (e2) =>
                e2.child(
                  div()
                    .px(6)
                    .py(10)
                    .text_size(11.5)
                    .text_color(t.dim)
                    .child("No changed files.")
                )
              )
              .children(
                this.files.slice(0, 150).map((f) => {
                  const sel = this.selectedFile === f.path;
                  return h_flex()
                    .id(`harness-wc-f-${f.path}`)
                    .h(26)
                    .px(7)
                    .gap(6)
                    .items_center()
                    .rounded(3)
                    .bg(sel ? t.selected : t.surface)
                    .cursor_pointer()
                    .hover((s) => s.bg(sel ? t.selected : t.hover))
                    .on_click((_e, cx2) => this.selectFile(cx2, f))
                    .child(
                      div()
                        .flex_none()
                        .w(18)
                        .text_size(10.5)
                        .font_semibold()
                        .text_color(codeColor(f.code))
                        .child(f.code)
                    )
                    .child(
                      div()
                        .flex_1()
                        .min_w(0)
                        .text_size(11.3)
                        .text_color(sel ? t.foreground : t.muted)
                        .truncate()
                        .child(f.path)
                    )
                    .when(f.add > 0, (e2) =>
                      e2.child(div().text_size(10.2).text_color(t.done).child(`+${f.add}`))
                    )
                    .when(f.del > 0, (e2) =>
                      e2.child(div().text_size(10.2).text_color(t.blocked).child(`-${f.del}`))
                    );
                })
              )
              .when(this.files.length > 150, (e2) =>
                e2.child(
                  div()
                    .px(7)
                    .py(4)
                    .text_size(10.8)
                    .text_color(t.dim)
                    .child(`... and ${this.files.length - 150} more files`)
                )
              )
          )
          // Selected file action bar
          .when(Boolean(activeFile), (e2) =>
            e2.child(
              h_flex()
                .flex_none()
                .px(8)
                .py(6)
                .gap(6)
                .items_center()
                .justify_between()
                .bg(t.chrome)
                .border_b(1)
                .border_color(t.border)
                .child(
                  div()
                    .flex_1()
                    .min_w(0)
                    .text_size(10.8)
                    .font_medium()
                    .text_color(t.foreground)
                    .truncate()
                    .child(activeFile.path)
                )
                .child(
                  h_flex()
                    .gap(5)
                    .items_center()
                    .child(
                      this.btn(
                        t,
                        "harness-wc-review",
                        "Ask Review",
                        (_e, cx2) => this.askReview(cx2, activeFile),
                        { h: 22, px: 7, textSize: 10.5 }
                      )
                    )
                    .when(!activeFile.isDir && this.confirmRevert !== activeFile.path, (e3) =>
                      e3.child(
                        this.btn(
                          t,
                          "harness-wc-revert",
                          activeFile.untracked ? "Delete File" : "Revert",
                          (_e, cx2) => {
                            this.confirmRevert = activeFile.path;
                            cx2.notify();
                          },
                          { dangerOutline: true, h: 22, px: 7, textSize: 10.5 }
                        )
                      )
                    )
                    .when(!activeFile.isDir && this.confirmRevert === activeFile.path, (e3) =>
                      e3
                        .child(
                          this.btn(
                            t,
                            "harness-wc-revert-ok",
                            "Sure?",
                            (_e, cx2) => this.revertFile(cx2, activeFile),
                            { danger: true, h: 22, px: 7, textSize: 10.5 }
                          )
                        )
                        .child(
                          this.btn(
                            t,
                            "harness-wc-revert-cancel",
                            "Cancel",
                            (_e, cx2) => {
                              this.confirmRevert = null;
                              cx2.notify();
                            },
                            { h: 22, px: 6, textSize: 10.5 }
                          )
                        )
                    )
                )
            )
          )
          // Diff view
          .child(
            v_flex()
              .id("harness-wc-diff")
              .flex_1()
              .min_h(0)
              .p(6)
              .bg(t.background)
              .font_family(termFont)
              .overflow_y_scrollbar()
              .when(!activeFile, (e2) =>
                e2.child(
                  div()
                    .p(8)
                    .text_size(11.2)
                    .text_color(t.dim)
                    .child("Select a file above to view diff.")
                )
              )
              .when(Boolean(activeFile) && this.loadingDiff, (e2) =>
                e2.child(div().p(8).text_size(11.2).text_color(t.dim).child("Loading diff..."))
              )
              .when(Boolean(activeFile) && !this.loadingDiff, (e2) =>
                e2.children(
                  this.diffRows.map((row, idx) => {
                    const bg =
                      row.kind === "+"
                        ? t.done + "1a"
                        : row.kind === "-"
                        ? t.blocked + "1a"
                        : row.kind === "@"
                        ? t.accent + "16"
                        : t.background;
                    const fg =
                      row.kind === "+"
                        ? t.done
                        : row.kind === "-"
                        ? t.blocked
                        : row.kind === "@"
                        ? t.accent
                        : t.foreground;
                    const prefix = row.kind === "+" ? "+" : row.kind === "-" ? "-" : row.kind === "@" ? "" : " ";
                    return h_flex()
                      .id(`harness-wc-dl-${idx}`)
                      .w_full()
                      .px(4)
                      .gap(6)
                      .bg(bg)
                      .child(
                        div()
                          .flex_none()
                          .w(28)
                          .text_size(10)
                          .text_color(t.dim)
                          .child(row.num)
                      )
                      .child(
                        div()
                          .flex_1()
                          .min_w(0)
                          .text_size(10.8)
                          .text_color(fg)
                          .child(`${prefix}${row.text}`)
                      );
                  })
                )
              )
          )
      );
  }
}
