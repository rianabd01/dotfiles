// Hardened Git Changes & Diff review panel scoped to the active worker's cwd.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Scrollbar } from "gpui-base";
import {
  exec,
  theme,
  shared,
  setShared,
  layout,
  terminals,
  appHome,
  window as appWindow,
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

const MAX_FILES = 150;
const MAX_DIFF_ROWS = 400;
const MAX_LINE_LEN = 1600;
const MAX_UNDO = 50;
const META_TTL_MS = 2000;

function findNode(node, id) {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return node;
  for (const ch of node.children ?? []) {
    const f = findNode(ch, id);
    if (f) return f;
  }
  return null;
}

function withAlpha(color, aa) {
  if (typeof color !== "string") return color;
  if (/^#[0-9a-fA-F]{6}$/.test(color)) return `${color}${aa}`;
  if (/^#[0-9a-fA-F]{8}$/.test(color)) return `${color.slice(0, 7)}${aa}`;
  return color;
}

function untab(str, width = 4) {
  if (!str.includes("\t")) return str;
  let out = "";
  let col = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === "\t") {
      const spaces = width - (col % width);
      out += " ".repeat(spaces);
      col += spaces;
    } else {
      out += ch;
      col++;
    }
  }
  return out;
}

function clipLine(str, max = MAX_LINE_LEN) {
  if (str.length <= max) return str;
  return `${str.slice(0, max)}… (truncated)`;
}

function parseDiffLines(text) {
  const normalized = String(text || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");
  let oldNum = 0;
  let newNum = 0;
  let inHunk = false;
  const rows = [];

  for (const rawLine of lines) {
    if (!inHunk) {
      if (/^@@+ /.test(rawLine)) {
        inHunk = true;
      } else {
        continue;
      }
    }
    if (rawLine.startsWith("diff --git ")) {
      inHunk = false;
      continue;
    }
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(rawLine);
    if (hunk) {
      oldNum = Number(hunk[1]);
      newNum = Number(hunk[2]);
      rows.push({ kind: "@", num: "", text: clipLine(untab(rawLine)) });
      continue;
    }
    if (/^@@@ /.test(rawLine)) {
      rows.push({ kind: "@", num: "", text: clipLine(untab(rawLine)) });
      continue;
    }
    if (rawLine.startsWith("+")) {
      rows.push({
        kind: "+",
        num: String(newNum++),
        text: clipLine(untab(rawLine.slice(1) || " ")),
      });
    } else if (rawLine.startsWith("-")) {
      rows.push({
        kind: "-",
        num: String(oldNum++),
        text: clipLine(untab(rawLine.slice(1) || " ")),
      });
    } else if (rawLine.startsWith(" ")) {
      oldNum++;
      rows.push({
        kind: " ",
        num: String(newNum++),
        text: clipLine(untab(rawLine.slice(1) || " ")),
      });
    } else if (rawLine) {
      rows.push({ kind: "", num: "", text: clipLine(untab(rawLine)) });
    }
  }
  return rows;
}

function parseStatusZ(stdout) {
  const tokens = String(stdout || "").split("\0");
  const out = [];
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const fpath = entry.slice(3);
    if (!fpath) continue;
    let oldPath = null;
    if (xy[0] === "R" || xy[0] === "C") {
      oldPath = tokens[++i] || null;
    }
    const untracked = xy === "??";
    const conflict = xy.includes("U") || xy === "AA" || xy === "DD";
    const staged = !untracked && !conflict && xy[0] !== " ";
    const hasUnstaged = untracked || (!conflict && xy[1] !== " ");
    const accepted = staged && !hasUnstaged && !conflict;
    const isDir = fpath.endsWith("/");
    let code = "M";
    if (conflict) code = "U";
    else if (untracked) code = "??";
    else if (xy[0] === "R") code = "R";
    else if (xy[0] === "C") code = "C";
    else if (xy.includes("D")) code = "D";
    else if (xy.includes("A")) code = "A";
    out.push({
      path: fpath,
      oldPath,
      code,
      untracked,
      conflict,
      staged,
      hasUnstaged,
      accepted,
      isDir,
      add: 0,
      del: 0,
      binary: false,
    });
  }
  return out;
}

function parseNumstatZ(stdout) {
  const map = new Map();
  const tokens = String(stdout || "").split("\0");
  for (const tok of tokens) {
    if (!tok) continue;
    const firstTab = tok.indexOf("\t");
    if (firstTab < 0) continue;
    const secondTab = tok.indexOf("\t", firstTab + 1);
    if (secondTab < 0) continue;
    const addStr = tok.slice(0, firstTab);
    const delStr = tok.slice(firstTab + 1, secondTab);
    const fpath = tok.slice(secondTab + 1);
    if (!fpath) continue;
    const binary = addStr === "-" || delStr === "-";
    const add = binary ? 0 : Number(addStr) || 0;
    const del = binary ? 0 : Number(delStr) || 0;
    const prev = map.get(fpath) || { add: 0, del: 0, binary: false };
    map.set(fpath, { add: prev.add + add, del: prev.del + del, binary: prev.binary || binary });
  }
  return map;
}

async function readHeadOid(root) {
  const res = await exec("git", [...READ, "rev-parse", "--verify", "--quiet", "HEAD"], {
    cwd: root,
    timeout: 8000,
  });
  if (res.code === 0 && res.stdout.trim()) {
    return { hasHead: true, oid: res.stdout.trim() };
  }
  return { hasHead: false, oid: "" };
}

async function readIndexEntry(root, fpath) {
  const res = await exec(
    "git",
    [...READ, "--literal-pathspecs", "ls-files", "--stage", "-z", "--", fpath],
    { cwd: root, timeout: 8000 }
  );
  if (res.code !== 0) {
    return { ok: false, mode: null, blob: null, unmerged: false };
  }
  const tokens = (res.stdout || "").split("\0").filter(Boolean);
  let mode = null;
  let blob = null;
  let unmerged = false;
  for (const tok of tokens) {
    const tab = tok.indexOf("\t");
    if (tab < 0) continue;
    const recPath = tok.slice(tab + 1);
    if (recPath !== fpath) continue;
    const meta = tok.slice(0, tab);
    const m = /^(\d+)\s+([0-9a-fA-F]+)\s+(\d+)$/.exec(meta);
    if (!m) continue;
    if (m[3] !== "0") {
      unmerged = true;
    } else {
      mode = m[1];
      blob = m[2];
    }
  }
  return { ok: true, mode, blob, unmerged };
}

async function applyIndexState(root, fpath, mode, blob) {
  if (blob && mode) {
    const res = await exec(
      "git",
      ["update-index", "--add", "--cacheinfo", mode, blob, fpath],
      { cwd: root, timeout: 10000 }
    );
    return res.code === 0;
  }
  const res = await exec(
    "git",
    ["--literal-pathspecs", "update-index", "--force-remove", "--", fpath],
    { cwd: root, timeout: 10000 }
  );
  return res.code === 0;
}

export default class HarnessWorkerChanges extends View {
  init(_props, cx) {
    this.workerName = null;
    this.workerAddr = null;
    this.cwd = null;
    this.repoRoot = null;
    this.repoSession = 0;
    this.hasHead = false;
    this.headOid = "";
    this.branch = "";
    this.isGit = null;
    this.error = null;
    this.files = [];
    this.selectedFile = null;
    this.diffRows = [];
    this.loading = false;
    this.loadingDiff = false;
    this.initializing = false;
    this.acting = false;
    this.undoStack = [];
    this.redoStack = [];
    this.watch = null;
    this.watchedRoot = null;
    this.watchGen = 0;
    this.scanRunning = false;
    this.rescanQueued = false;
    this.forceResetQueued = false;
    this.pendingRefresh = false;
    this.diffSeq = 0;
    this.lastCountKey = null;
    this.workersMeta = {};
    this.lastStateLoadMs = 0;

    if (checking()) return;

    this.refresh(cx, false);
  }

  async close() {
    this.stopWatch();
  }

  panelActive() {
    const tree = layout();
    const stack = findNode(tree, "center-stack");
    if (stack && stack.active !== "worker-view") return false;
    const panel = findNode(tree, "worker-changes");
    if (panel && panel.hidden) return false;
    if (shared("harness.activeKind") === "process") return false;
    const win = appWindow();
    if (win && win.visible === false) return false;
    return true;
  }

  stopWatch() {
    this.watchGen++;
    this.watchedRoot = null;
    try {
      this.watch?.cancel?.();
    } catch {
      // ignore
    }
    this.watch = null;
  }

  resolveWorker() {
    const treeTerm = findNode(layout(), "worker-live-term")?.content?.terminal || null;
    const addr = shared("harness.activeWorkerAddr") || treeTerm || null;
    const term = addr ? terminals().find((x) => x.address === addr) : null;
    const metaKey = addr
      ? Object.keys(this.workersMeta).find((k) => this.workersMeta[k]?.address === addr)
      : null;
    const name =
      term?.name ||
      metaKey ||
      shared("harness.selectedWorker") ||
      addr ||
      "worker";
    const meta = (metaKey && this.workersMeta[metaKey]) || (name && this.workersMeta[name]) || null;
    const cwd = term?.cwd || meta?.cwd || null;
    return { name, addr, cwd };
  }

  publishCount(addr, count) {
    const key = `${addr || ""}:${count}`;
    if (this.lastCountKey !== key) {
      this.lastCountKey = key;
      setShared("harness.changesCount", addr ? { addr, count } : null);
    }
  }

  resetRepoState(clearStacks = true) {
    this.repoRoot = null;
    this.hasHead = false;
    this.headOid = "";
    this.branch = "";
    this.files = [];
    this.selectedFile = null;
    this.diffRows = [];
    this.diffSeq++;
    this.loadingDiff = false;
    if (clearStacks) {
      this.repoSession++;
      this.undoStack = [];
      this.redoStack = [];
    }
  }

  startWatch(root, cx) {
    if (!root || this.watchedRoot === root) return;
    this.stopWatch();
    const gen = this.watchGen;
    this.watchedRoot = root;
    cx.spawn(async (cx2) => {
      for (;;) {
        if (this.watchGen !== gen || this.watchedRoot !== root) break;
        try {
          this.watch = watchFolder(root);
          const changed = await this.watch;
          if (this.watchGen !== gen || this.watchedRoot !== root) break;
          if (!changed || !changed.length) break;
          if (this.acting || !this.panelActive()) continue;
          const meaningful = changed.some(
            (p) => !String(p).endsWith(".git/index.lock")
          );
          if (!meaningful) continue;
          await this.scanRepo(cx2, false);
        } catch {
          if (this.watchGen === gen) {
            this.watchedRoot = null;
            this.watch = null;
          }
          break;
        }
      }
    });
  }

  async loadMeta(force = false) {
    const now = Date.now();
    if (!force && now - this.lastStateLoadMs < META_TTL_MS) return;
    this.lastStateLoadMs = now;
    try {
      const raw = await readTextFile(`${appHome()}/harness/state.json`).catch(() => null);
      if (raw) {
        const parsed = JSON.parse(raw);
        this.workersMeta = parsed.workers && typeof parsed.workers === "object" ? parsed.workers : {};
      }
    } catch {
      // ignore malformed state
    }
  }

  async scanRepo(cx, forceReset = false) {
    if (this.scanRunning) {
      this.rescanQueued = true;
      if (forceReset) this.forceResetQueued = true;
      return;
    }
    this.scanRunning = true;
    this.loading = true;
    let nextForce = forceReset;
    try {
      do {
        this.rescanQueued = false;
        const doReset = nextForce;
        this.forceResetQueued = false;
        await this.scanOnce(cx, doReset);
        nextForce = this.forceResetQueued;
      } while (this.rescanQueued);
    } finally {
      this.scanRunning = false;
      this.loading = false;
      this.pendingRefresh = false;
      cx.notify();
    }
  }

  async scanOnce(cx, forceReset) {
    try {
      await this.loadMeta(forceReset);
      const { name, addr, cwd } = this.resolveWorker();
      const workerChanged = addr !== this.workerAddr || cwd !== this.cwd;
      this.workerName = name;
      this.workerAddr = addr;
      if (workerChanged || forceReset) {
        this.cwd = cwd;
        this.selectedFile = null;
        this.diffRows = [];
        this.diffSeq++;
        this.loadingDiff = false;
      }
      this.error = null;

      if (!cwd) {
        this.stopWatch();
        this.isGit = false;
        this.resetRepoState(true);
        this.publishCount(addr, 0);
        return;
      }

      const top = await exec("git", [...READ, "rev-parse", "--show-toplevel"], {
        cwd,
        timeout: 8000,
      });
      // Guard against worker switching mid-await.
      const afterTop = this.resolveWorker();
      if (afterTop.addr !== addr || afterTop.cwd !== cwd) {
        this.rescanQueued = true;
        return;
      }

      if (top.code !== 0 || !top.stdout.trim()) {
        this.stopWatch();
        this.isGit = false;
        this.resetRepoState(true);
        this.publishCount(addr, 0);
        return;
      }

      const root = top.stdout.trim();
      const head = await readHeadOid(root);
      const afterHead = this.resolveWorker();
      if (afterHead.addr !== addr || afterHead.cwd !== cwd) {
        this.rescanQueued = true;
        return;
      }

      const repoChanged = root !== this.repoRoot;
      const headChanged = head.oid !== this.headOid || head.hasHead !== this.hasHead;
      if (repoChanged || headChanged) {
        this.repoSession++;
        this.undoStack = [];
        this.redoStack = [];
      }
      this.isGit = true;
      this.repoRoot = root;
      this.hasHead = head.hasHead;
      this.headOid = head.oid;
      this.startWatch(root, cx);

      const numstatCalls = head.hasHead
        ? [exec("git", [...READ, "diff", "HEAD", "--numstat", "-z", "--no-renames"], { cwd: root, timeout: 10000 })]
        : [
            exec("git", [...READ, "diff", "--cached", "--numstat", "-z", "--no-renames"], { cwd: root, timeout: 10000 }),
            exec("git", [...READ, "diff", "--numstat", "-z", "--no-renames"], { cwd: root, timeout: 10000 }),
          ];

      const [brRes, stRes, ...nsResults] = await Promise.all([
        exec("git", [...READ, "branch", "--show-current"], { cwd: root, timeout: 8000 }),
        exec("git", [...READ, "status", "--porcelain=v1", "-z", "-unormal"], { cwd: root, timeout: 10000 }),
        ...numstatCalls,
      ]);

      const afterScan = this.resolveWorker();
      if (afterScan.addr !== addr || afterScan.cwd !== cwd) {
        this.rescanQueued = true;
        return;
      }

      if (stRes.code !== 0) {
        this.error = (stRes.stderr || stRes.stdout || "git status failed").trim().slice(0, 140);
        return;
      }

      const branchName = (brRes.stdout || "").trim();
      this.branch = branchName || (head.hasHead ? head.oid.slice(0, 7) : "unborn");

      const stats = new Map();
      for (const ns of nsResults) {
        if (ns.code !== 0) continue;
        const part = parseNumstatZ(ns.stdout || "");
        for (const [k, v] of part.entries()) {
          const prev = stats.get(k) || { add: 0, del: 0, binary: false };
          stats.set(k, { add: prev.add + v.add, del: prev.del + v.del, binary: prev.binary || v.binary });
        }
      }

      const list = parseStatusZ(stRes.stdout || "");
      for (const item of list) {
        const st = stats.get(item.path);
        if (st) {
          item.add = st.add;
          item.del = st.del;
          item.binary = st.binary;
        }
      }

      this.files = list;
      this.publishCount(addr, list.filter((f) => !f.accepted).length);

      if (this.selectedFile && !list.some((f) => f.path === this.selectedFile)) {
        this.selectedFile = null;
        this.diffRows = [];
        this.diffSeq++;
        this.loadingDiff = false;
      } else if (this.selectedFile) {
        const cur = list.find((f) => f.path === this.selectedFile);
        if (cur) {
          const seq = ++this.diffSeq;
          await this.fetchDiff(cur, seq, root);
        }
      }
    } catch (err) {
      this.error = String(err?.message || err).slice(0, 140);
    }
  }

  refresh(cx, forceReset = false) {
    if (this.pendingRefresh && !forceReset) return;
    this.pendingRefresh = true;
    cx.spawn(async (cx2) => {
      await this.scanRepo(cx2, forceReset);
    });
  }

  async fetchDiff(file, seq, root) {
    if (!root || !file) return;
    this.loadingDiff = true;
    let rows = [];
    try {
      if (file.isDir) {
        rows = [{ kind: "", num: "", text: "(untracked directory)" }];
      } else if (file.untracked) {
        const full = `${root}/${file.path}`;
        const text = await readTextFile(full).catch(() => null);
        if (text === null) {
          rows = [{ kind: "", num: "", text: "(binary, too large, or unreadable file)" }];
        } else if (text.includes("\0")) {
          rows = [{ kind: "", num: "", text: "(binary file · no text diff)" }];
        } else {
          const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\n$/, "");
          if (normalized === "") {
            rows = [{ kind: "", num: "", text: "(empty file)" }];
          } else {
            const allLines = normalized.split("\n");
            const capped = allLines.slice(0, MAX_DIFF_ROWS);
            rows = capped.map((l, i) => ({
              kind: "+",
              num: String(i + 1),
              text: clipLine(untab(l || " ")),
            }));
            if (allLines.length > MAX_DIFF_ROWS) {
              rows.push({
                kind: "@",
                num: "",
                text: `... (${allLines.length - MAX_DIFF_ROWS} more lines truncated)`,
              });
            }
          }
        }
      } else {
        const diffArgs = [...READ, "--literal-pathspecs", "diff"];
        if (file.accepted) {
          if (this.hasHead) diffArgs.push("HEAD");
          else diffArgs.push("--cached");
        }
        diffArgs.push("--no-ext-diff", "--no-textconv", "--no-color", "--", file.path);

        const res = await exec("git", diffArgs, { cwd: root, timeout: 10000 });
        if (res.code !== 0) {
          rows = [{ kind: "", num: "", text: `(git diff error: ${(res.stderr || "").trim().slice(0, 100)})` }];
        } else {
          const allRows = parseDiffLines(res.stdout || "");
          if (!allRows.length) {
            rows = [{ kind: "", num: "", text: file.binary ? "(binary file changed)" : "(no text diff)" }];
          } else {
            rows = allRows.slice(0, MAX_DIFF_ROWS);
            if (allRows.length > MAX_DIFF_ROWS) {
              rows.push({
                kind: "@",
                num: "",
                text: `... (${allRows.length - MAX_DIFF_ROWS} more lines truncated)`,
              });
            }
          }
        }
      }
    } catch {
      rows = [{ kind: "", num: "", text: "(failed to load diff)" }];
    }

    if (seq === this.diffSeq && this.repoRoot === root && this.selectedFile === file.path) {
      this.diffRows = rows;
      this.loadingDiff = false;
    }
  }

  selectFile(cx, file) {
    this.selectedFile = file.path;
    this.diffRows = [];
    this.loadingDiff = true;
    const seq = ++this.diffSeq;
    const root = this.repoRoot;
    cx.notify();
    cx.spawn(async (cx2) => {
      await this.fetchDiff(file, seq, root);
      cx2.notify();
    });
  }

  initGit(cx) {
    const cwd = this.cwd;
    if (!cwd || this.initializing) return;
    this.initializing = true;
    cx.notify();
    cx.spawn(async (cx2) => {
      try {
        const res = await exec("git", ["init"], { cwd, timeout: 10000 });
        if (res.code === 0) {
          notify({ title: "Git repo initialized", body: cwd, level: "success" });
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

  acceptFile(cx, file) {
    if (
      this.acting ||
      !this.isGit ||
      !this.repoRoot ||
      !file ||
      file.isDir ||
      file.conflict ||
      !file.hasUnstaged
    ) {
      return;
    }
    const root = this.repoRoot;
    const session = this.repoSession;
    const headOid = this.headOid;
    const fpath = file.path;
    this.acting = true;
    cx.notify();

    cx.spawn(async (cx2) => {
      try {
        const prev = await readIndexEntry(root, fpath);
        if (!prev.ok) throw new Error("Failed to read git index");
        if (prev.unmerged) {
          throw new Error("Resolve merge conflict before accepting");
        }

        const addRes = await exec(
          "git",
          ["--literal-pathspecs", "add", "-A", "--", fpath],
          { cwd: root, timeout: 10000 }
        );
        if (addRes.code !== 0) {
          throw new Error((addRes.stderr || addRes.stdout || "git add failed").slice(0, 160));
        }

        const after = await readIndexEntry(root, fpath);
        if (!after.ok) throw new Error("Failed to verify git index");

        if (after.mode === prev.mode && after.blob === prev.blob) {
          notify({ title: "No stageable changes", body: fpath, level: "info" });
        } else if (this.repoSession === session && this.repoRoot === root) {
          this.undoStack.push({
            headOid,
            path: fpath,
            prevMode: prev.mode,
            prevBlob: prev.blob,
            afterMode: after.mode,
            afterBlob: after.blob,
          });
          if (this.undoStack.length > MAX_UNDO) this.undoStack.shift();
          this.redoStack = [];
        }
        if (this.repoSession === session) {
          await this.scanRepo(cx2, false);
        }
      } catch (err) {
        notify({ title: "Accept failed", body: String(err?.message || err), level: "error" });
      } finally {
        this.acting = false;
        cx2.notify();
      }
    });
  }

  undoAction(cx) {
    if (this.acting || !this.isGit || !this.repoRoot || this.undoStack.length === 0) return;
    const root = this.repoRoot;
    const session = this.repoSession;
    const entry = this.undoStack[this.undoStack.length - 1];
    this.acting = true;
    cx.notify();

    cx.spawn(async (cx2) => {
      try {
        const curHead = await readHeadOid(root);
        const curIdx = await readIndexEntry(root, entry.path);
        if (
          curHead.oid !== entry.headOid ||
          !curIdx.ok ||
          curIdx.unmerged ||
          curIdx.mode !== entry.afterMode ||
          curIdx.blob !== entry.afterBlob
        ) {
          if (this.repoSession === session) {
            this.undoStack = [];
            this.redoStack = [];
          }
          notify({
            title: "Undo skipped",
            body: "Git state changed externally.",
            level: "warning",
          });
          if (this.repoSession === session) await this.scanRepo(cx2, false);
          return;
        }

        const ok = await applyIndexState(root, entry.path, entry.prevMode, entry.prevBlob);
        if (!ok) {
          throw new Error(`Could not undo ${entry.path}`);
        }
        if (this.repoSession === session && this.repoRoot === root) {
          this.undoStack.pop();
          this.redoStack.push(entry);
          await this.scanRepo(cx2, false);
        }
      } catch (err) {
        notify({ title: "Undo failed", body: String(err?.message || err), level: "error" });
      } finally {
        this.acting = false;
        cx2.notify();
      }
    });
  }

  redoAction(cx) {
    if (this.acting || !this.isGit || !this.repoRoot || this.redoStack.length === 0) return;
    const root = this.repoRoot;
    const session = this.repoSession;
    const entry = this.redoStack[this.redoStack.length - 1];
    this.acting = true;
    cx.notify();

    cx.spawn(async (cx2) => {
      try {
        const curHead = await readHeadOid(root);
        const curIdx = await readIndexEntry(root, entry.path);
        if (
          curHead.oid !== entry.headOid ||
          !curIdx.ok ||
          curIdx.unmerged ||
          curIdx.mode !== entry.prevMode ||
          curIdx.blob !== entry.prevBlob
        ) {
          if (this.repoSession === session) {
            this.redoStack = [];
          }
          notify({
            title: "Redo skipped",
            body: "Git state changed externally.",
            level: "warning",
          });
          if (this.repoSession === session) await this.scanRepo(cx2, false);
          return;
        }

        const ok = await applyIndexState(root, entry.path, entry.afterMode, entry.afterBlob);
        if (!ok) {
          throw new Error(`Could not redo ${entry.path}`);
        }
        if (this.repoSession === session && this.repoRoot === root) {
          this.redoStack.pop();
          this.undoStack.push(entry);
          await this.scanRepo(cx2, false);
        }
      } catch (err) {
        notify({ title: "Redo failed", body: String(err?.message || err), level: "error" });
      } finally {
        this.acting = false;
        cx2.notify();
      }
    });
  }

  btn(t, id, label, onClick, opts = {}) {
    const primary = Boolean(opts.primary);
    const danger = Boolean(opts.danger);
    return h_flex()
      .id(id)
      .h(opts.h || 24)
      .px(opts.px ?? 4)
      .flex_none()
      .items_center()
      .justify_center()
      .text_size(opts.textSize || 11.2)
      .when(primary || danger, (el) => el.font_semibold())
      .when(!primary && !danger, (el) => el.font_medium())
      .text_color(primary ? t.accent : danger ? t.blocked : t.muted)
      .cursor_pointer()
      .hover((s) => (primary || danger ? s.opacity(0.8) : s.text_color(t.foreground)))
      .on_click(onClick)
      .child(label);
  }

  render(cx) {
    const t = theme();
    const termFont = String(settings()?.font_family || "JetBrains Mono");
    const { addr, cwd } = this.resolveWorker();
    if (!checking() && (addr !== this.workerAddr || cwd !== this.cwd) && !this.pendingRefresh) {
      this.refresh(cx, false);
    }

    const activeFile = this.files.find((f) => f.path === this.selectedFile) || null;
    const codeColor = (code) =>
      code === "U"
        ? t.blocked
        : code === "A" || code === "??"
        ? t.done
        : code === "D"
        ? t.blocked
        : t.working;
    const canUndo = Boolean(this.isGit && !this.acting && this.undoStack.length > 0);
    const canRedo = Boolean(this.isGit && !this.acting && this.redoStack.length > 0);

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
              .gap(2)
              .items_center()
              .child(
                h_flex()
                  .id("harness-wc-undo")
                  .size(22)
                  .flex_none()
                  .items_center()
                  .justify_center()
                  .text_color(canUndo ? t.muted : t.dim)
                  .when(!canUndo, (el) => el.opacity(0.35))
                  .when(canUndo, (el) =>
                    el
                      .cursor_pointer()
                      .hover((s) => s.text_color(t.foreground))
                      .on_click((_e, cx2) => this.undoAction(cx2))
                  )
                  .tooltip("Undo")
                  .child(svg("mods/harness-worker-bar/undo.svg").size(13))
              )
              .child(
                h_flex()
                  .id("harness-wc-redo")
                  .size(22)
                  .flex_none()
                  .items_center()
                  .justify_center()
                  .text_color(canRedo ? t.muted : t.dim)
                  .when(!canRedo, (el) => el.opacity(0.35))
                  .when(canRedo, (el) =>
                    el
                      .cursor_pointer()
                      .hover((s) => s.text_color(t.foreground))
                      .on_click((_e, cx2) => this.redoAction(cx2))
                  )
                  .tooltip("Redo")
                  .child(svg("mods/harness-worker-bar/redo.svg").size(13))
              )
              .child(
                h_flex()
                  .id("harness-wc-refresh")
                  .size(22)
                  .flex_none()
                  .items_center()
                  .justify_center()
                  .text_color(t.dim)
                  .cursor_pointer()
                  .hover((s) => s.text_color(t.foreground))
                  .tooltip("Refresh")
                  .on_click((_e, cx2) => this.refresh(cx2, false))
                  .child(
                    svg("mods/harness-worker-bar/refresh.svg")
                      .size(13)
                      .when(this.loading, (el) => el.spin(900))
                  )
              )
          )
      )
      // Transient error banner
      .when(Boolean(this.error), (el) =>
        el.child(
          h_flex()
            .flex_none()
            .px(10)
            .py(6)
            .gap(8)
            .items_center()
            .justify_between()
            .bg(withAlpha(t.blocked, "1f"))
            .border_b(1)
            .border_color(withAlpha(t.blocked, "55"))
            .child(
              div()
                .flex_1()
                .min_w(0)
                .text_size(10.8)
                .text_color(t.blocked)
                .truncate()
                .child(this.error)
            )
            .child(
              this.btn(t, "harness-wc-retry", "Retry", (_e, cx2) => this.refresh(cx2, false), {
                primary: true,
                h: 20,
                textSize: 10.5,
              })
            )
        )
      )
      // Loading initial state
      .when(this.isGit === null, (el) =>
        el.child(
          div()
            .p(16)
            .text_size(11.5)
            .text_color(t.dim)
            .child("Loading changes...")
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
              e2.child(div().text_size(11).text_color(t.dim).truncate().child(this.cwd))
            )
            .when(Boolean(this.cwd), (e2) =>
              e2.child(
                this.btn(
                  t,
                  "harness-wc-git-init",
                  this.initializing ? "Initializing..." : "git init",
                  (_e, cx2) => this.initGit(cx2),
                  { primary: true, h: 26, px: 10, textSize: 11.2 }
                )
              )
            )
        )
      )
      // Git repo state
      .when(this.isGit === true, (el) =>
        el
          // File list (fixed viewport + absolute Scrollbar)
          .child(
            div()
              .flex_none()
              .h(170)
              .relative()
              .border_b(1)
              .border_color(t.border)
              .child(
                v_flex()
                  .id("harness-wc-files")
                  .absolute()
                  .inset_0()
                  .p(6)
                  .pr(10)
                  .gap(2)
                  .overflow_y_scroll()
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
                    this.files.slice(0, MAX_FILES).map((f, idx) => {
                      const sel = this.selectedFile === f.path;
                      const label = f.oldPath ? `${f.oldPath} → ${f.path}` : f.path;
                      return h_flex()
                        .id(`harness-wc-f-${idx}`)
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
                            .text_color(f.accepted ? t.done : codeColor(f.code))
                            .child(f.accepted ? "✓" : f.code)
                        )
                        .child(
                          div()
                            .flex_1()
                            .min_w(0)
                            .text_size(11.3)
                            .text_color(sel ? t.foreground : t.muted)
                            .truncate()
                            .child(label)
                        )
                        .when(f.binary, (e2) =>
                          e2.child(div().text_size(10).text_color(t.dim).child("bin"))
                        )
                        .when(!f.binary && f.add > 0, (e2) =>
                          e2.child(div().text_size(10.2).text_color(t.done).child(`+${f.add}`))
                        )
                        .when(!f.binary && f.del > 0, (e2) =>
                          e2.child(div().text_size(10.2).text_color(t.blocked).child(`-${f.del}`))
                        );
                    })
                  )
                  .when(this.files.length > MAX_FILES, (e2) =>
                    e2.child(
                      div()
                        .px(7)
                        .py(4)
                        .text_size(10.8)
                        .text_color(t.dim)
                        .child(`... and ${this.files.length - MAX_FILES} more files`)
                    )
                  )
              )
              .child(Scrollbar.vertical("harness-wc-files").absolute().inset_0())
          )
          // Selected file header bar
          .when(Boolean(activeFile), (e2) =>
            e2.child(
              h_flex()
                .flex_none()
                .px(8)
                .py(6)
                .gap(8)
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
                .when(activeFile.staged && activeFile.hasUnstaged, (e3) =>
                  e3.child(div().flex_none().text_size(10).text_color(t.dim).child("Unstaged"))
                )
                .when(activeFile.conflict, (e3) =>
                  e3.child(div().flex_none().text_size(10.5).text_color(t.blocked).child("Conflict"))
                )
                .when(!activeFile.isDir && !activeFile.conflict && activeFile.hasUnstaged, (e3) =>
                  e3.child(
                    h_flex()
                      .id("harness-wc-accept")
                      .px(4)
                      .h(20)
                      .flex_none()
                      .items_center()
                      .text_size(10.8)
                      .font_semibold()
                      .text_color(t.accent)
                      .cursor_pointer()
                      .hover((s) => s.opacity(0.8))
                      .on_click((_e, cx2) => this.acceptFile(cx2, activeFile))
                      .child(this.acting ? "..." : "Accept")
                  )
                )
                .when(!activeFile.isDir && activeFile.accepted, (e3) =>
                  e3.child(
                    div()
                      .flex_none()
                      .text_size(10.5)
                      .text_color(t.done)
                      .child("Accepted")
                  )
                )
            )
          )
          // Diff view (flex_1 viewport + absolute Scrollbar)
          .child(
            div()
              .flex_1()
              .min_h(0)
              .relative()
              .bg(t.background)
              .child(
                v_flex()
                  .id("harness-wc-diff")
                  .absolute()
                  .inset_0()
                  .p(6)
                  .pr(10)
                  .font_family(termFont)
                  .overflow_y_scroll()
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
                            ? withAlpha(t.done, "1a")
                            : row.kind === "-"
                            ? withAlpha(t.blocked, "1a")
                            : row.kind === "@"
                            ? withAlpha(t.accent, "16")
                            : t.background;
                        const fg =
                          row.kind === "+"
                            ? t.done
                            : row.kind === "-"
                            ? t.blocked
                            : row.kind === "@"
                            ? t.accent
                            : t.foreground;
                        const prefix =
                          row.kind === "+"
                            ? "+"
                            : row.kind === "-"
                            ? "-"
                            : row.kind === "@"
                            ? ""
                            : " ";
                        return h_flex()
                          .id(`harness-wc-dl-${idx}`)
                          .w_full()
                          .px(4)
                          .gap(6)
                          .bg(bg)
                          .child(
                            div()
                              .flex_none()
                              .min_w(36)
                              .text_right()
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
              .child(Scrollbar.vertical("harness-wc-diff").absolute().inset_0())
          )
      );
  }
}
