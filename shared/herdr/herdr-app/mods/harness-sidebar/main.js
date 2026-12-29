// Herdr Harness Sidebar: Home button, Coordinator (Sir RWA), and live Workers list.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import {
  terminals,
  agents,
  spaces,
  run,
  theme,
  shared,
  setShared,
  layout,
  home,
  checking,
  exec,
  watchFolder,
  readTextFile,
  pickFolder,
  notify,
} from "herdr";

const AGENT_OPTIONS = ["agy", "codex", "opencode", "gemini"];
const STATUS_LABEL = {
  working: "Working",
  blocked: "Needs input",
  done: "Done",
  idle: "Idle",
};

function sanitizeName(s) {
  return String(s || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
}

function findNode(node, id) {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return node;
  for (const ch of node.children ?? []) {
    const f = findNode(ch, id);
    if (f) return f;
  }
  return null;
}

function setWorkerLiveTerm(tree, content) {
  let termNode = findNode(tree, "worker-live-term");
  if (termNode) {
    termNode.content = content;
    return;
  }
  const body = findNode(tree, "worker-body");
  if (body && Array.isArray(body.children)) {
    body.children.unshift({
      id: "worker-live-term",
      type: "block",
      content,
      size: { weight: 1.35 },
      min: 260,
      background: "background",
    });
  }
}

function openLiveWorker(w) {
  setShared("harness.activeKind", "worker");
  setShared("harness.selectedWorker", w.name);
  setShared("harness.selectedProcess", null);
  setShared("harness.activeWorkerAddr", w.address);
  setShared("harness.activeWorkerProject", w.project || "");
  setShared("harness.changesCount", null);
  setShared("harness.tab", "workers");
  const tree = JSON.parse(JSON.stringify(layout()));
  setWorkerLiveTerm(tree, { terminal: w.address });
  const histNode = findNode(tree, "worker-history");
  if (histNode) histNode.hidden = false;
  const stack = findNode(tree, "center-stack");
  if (stack) stack.active = "worker-view";
  run("layout.set", { layout: tree });
}

function openLiveProcess(p) {
  setShared("harness.activeKind", "process");
  setShared("harness.selectedWorker", null);
  setShared("harness.selectedProcess", p.address);
  setShared("harness.activeWorkerAddr", p.address);
  setShared("harness.activeWorkerProject", p.project || "");
  setShared("harness.changesCount", null);
  const tree = JSON.parse(JSON.stringify(layout()));
  setWorkerLiveTerm(tree, { terminal: p.address });
  const changesNode = findNode(tree, "worker-changes");
  if (changesNode) changesNode.hidden = true;
  const histNode = findNode(tree, "worker-history");
  if (histNode) histNode.hidden = true;
  const stack = findNode(tree, "center-stack");
  if (stack) stack.active = "worker-view";
  run("layout.set", { layout: tree });
}

function returnToBoard() {
  setShared("harness.activeKind", null);
  setShared("harness.selectedWorker", null);
  setShared("harness.selectedProcess", null);
  setShared("harness.activeWorkerAddr", null);
  setShared("harness.activeWorkerProject", null);
  setShared("harness.changesCount", null);
  const tree = JSON.parse(JSON.stringify(layout()));
  setWorkerLiveTerm(tree, { mod: "harness-worker-bar", props: { placeholder: true } });
  const histNode = findNode(tree, "worker-history");
  if (histNode) histNode.hidden = false;
  const stack = findNode(tree, "center-stack");
  if (stack) stack.active = "board";
  run("layout.set", { layout: tree });
}

function defaultState() {
  return {
    config: {
      coordinatorName: "Sir RWA",
      defaultAgent: "agy",
      maxWorkers: 20,
      projectsRoot: home() + "/Project",
    },
    inbox: [],
    tasks: [],
    workers: {},
    processes: {},
    history: [],
  };
}

function termNum(addr) {
  const m = /^t([0-9a-f]+)$/i.exec(String(addr || ""));
  return m ? parseInt(m[1], 16) : 0;
}

function isPlainShell(term) {
  if (!term) return false;
  if (term.program?.shell) return true;
  const k = String(term.program?.key || "").toLowerCase();
  return k === "zsh" || k === "bash" || k === "fish" || k === "sh" || k === "shell";
}

function pickBestCoordinator(list) {
  if (!list.length) return null;
  const sorted = [...list].sort((a, b) => {
    const aShell = isPlainShell(a) ? 1 : 0;
    const bShell = isPlainShell(b) ? 1 : 0;
    if (aShell !== bShell) return aShell - bShell;
    return termNum(b.address) - termNum(a.address);
  });
  return sorted[0];
}

export default class HarnessSidebar extends View {
  init(_props, cx) {
    this.state = defaultState();
    this.projects = [];
    this.coordAgent = "agy";
    this.showCoordLauncher = false;
    this.showSpawn = false;
    this.spawnAgent = "agy";
    this.spawnFolder = "";
    this.spawning = false;
    this.startingCoord = false;
    this.startingProc = false;
    this.nameInput = InputState.new({ placeholder: "worker-name (e.g. api-be)" });
    this.taskInput = InputState.new({ placeholder: "initial task (optional, Enter to run)" });
    this.nameInput.on("submit", (_e, cx2) => this.spawnWorker(cx2));
    this.taskInput.on("submit", (_e, cx2) => this.spawnWorker(cx2));
    this.watch = null;

    if (checking()) return;

    this.reload(cx);
    this.startWatch(cx);
  }

  startWatch(cx) {
    const dir = home() + "/.config/herdr-app/harness";
    cx.spawn(async (cx) => {
      for (;;) {
        try {
          this.watch = watchFolder(dir);
          const changed = await this.watch;
          if (!changed || !changed.length) break;
          await this.loadData();
          cx.notify();
        } catch {
          break;
        }
      }
    });
  }

  async loadData() {
    try {
      const raw = await readTextFile(home() + "/.config/herdr-app/harness/state.json");
      if (raw) {
        const parsed = JSON.parse(raw);
        this.state = {
          ...defaultState(),
          ...parsed,
          config: { ...defaultState().config, ...(parsed.config || {}) },
          inbox: Array.isArray(parsed.inbox) ? parsed.inbox : [],
          tasks: Array.isArray(parsed.tasks) ? parsed.tasks : [],
          workers: parsed.workers && typeof parsed.workers === "object" ? parsed.workers : {},
          processes: parsed.processes && typeof parsed.processes === "object" ? parsed.processes : {},
        };
      }
    } catch {
      // keep existing state
    }
    try {
      const res = await exec("herdr-harness", ["projects"], { timeout: 8000 });
      if (res.code === 0 && res.stdout) {
        const arr = JSON.parse(res.stdout);
        if (Array.isArray(arr)) this.projects = arr;
      }
    } catch {
      // ignore
    }
  }

  reload(cx) {
    cx.spawn(async (cx) => {
      await this.loadData();
      if (!this.spawnFolder && this.projects.length > 0) {
        this.spawnFolder = this.projects[0].path;
      }
      cx.notify();
    });
  }

  findCoordinator(allTerms, liveAgents = []) {
    const coordName = (this.state.config.coordinatorName || "Sir RWA").toLowerCase();
    const coordNames = new Set([coordName, coordName.replace(/\s+/g, "-"), "sir-rwa", "sir rwa", "coordinator"]);
    const live = allTerms.filter((t) => !t.state || t.state === "live");
    const labeled = live.filter((t) => t.labels && t.labels["harness.role"] === "coordinator");
    if (labeled.length) return pickBestCoordinator(labeled);

    const byName = live.filter((t) => coordNames.has(String(t.name || "").toLowerCase()));
    if (byName.length) return pickBestCoordinator(byName);

    const matchingAddrs = new Set(
      liveAgents
        .filter(
          (a) =>
            coordNames.has(String(a.tab_name || "").toLowerCase()) ||
            coordNames.has(String(a.pane_name || "").toLowerCase())
        )
        .map((a) => a.address)
    );
    const byAgentMeta = live.filter((t) => matchingAddrs.has(t.address));
    return pickBestCoordinator(byAgentMeta);
  }

  getWorkerList(allTerms, coord) {
    const coordAddr = coord ? coord.address : null;
    const live = allTerms.filter((t) => !t.state || t.state === "live");
    const tracked = this.state.workers || {};
    const map = new Map();

    // Live workers first (strictly labeled/parented/tracked, excluding processes)
    for (const term of live) {
      if (coordAddr && term.address === coordAddr) continue;
      if (term.labels?.["harness.role"] === "process") continue;
      const isWorker =
        term.labels?.["harness.role"] === "worker" ||
        (coordAddr && term.parent === coordAddr && Boolean(term.program?.agent)) ||
        (term.name && Boolean(tracked[term.name]));
      if (!isWorker) continue;
      const key = term.name || term.address;
      const meta = tracked[key] || {};
      map.set(key, {
        key,
        name: key,
        address: term.address,
        project: term.labels?.["harness.project"] || meta.project || "",
        status: term.status || meta.status || "idle",
        live: true,
      });
    }

    // Tracked offline workers
    for (const [k, meta] of Object.entries(tracked)) {
      if (!map.has(k)) {
        map.set(k, {
          key: k,
          name: meta.name || k,
          address: meta.address || "",
          project: meta.project || "",
          status: meta.status || "idle",
          live: false,
        });
      }
    }

    const rank = { blocked: 4, done: 3, working: 2, idle: 1 };
    return Array.from(map.values()).sort((a, b) => {
      if (a.live !== b.live) return a.live ? -1 : 1;
      const ra = rank[a.status] || 0;
      const rb = rank[b.status] || 0;
      if (ra !== rb) return rb - ra;
      return a.name.localeCompare(b.name);
    });
  }

  startCoordinator(cx) {
    if (this.startingCoord) return;
    this.startingCoord = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const promptPath = home() + "/.config/herdr-app/harness/COORDINATOR_PROMPT.md";
        const promptText =
          (await readTextFile(promptPath)) ||
          "You are Sir RWA, the Herdr Harness Coordinator. Use the herdr-harness CLI and hc to delegate work to workers.";
        const argv =
          this.coordAgent === "codex"
            ? ["codex", "--no-daemon", "--sandbox", "danger-full-access"]
            : this.coordAgent === "agy"
            ? ["agy", "-i"]
            : [this.coordAgent];
        const coordName = this.state.config.coordinatorName || "Sir RWA";
        const projectsRoot = this.state.config.projectsRoot || home() + "/Project";
        const res = await exec(
          "herdr-app",
          [
            "do",
            "tab.new",
            "--name",
            coordName,
            "--folder",
            projectsRoot,
            "--argv",
            JSON.stringify(argv),
            "--task",
            promptText,
            "--focus",
            "true",
          ],
          { timeout: 20000 }
        );
        if (res.code === 0 && res.stdout) {
          try {
            const parsed = JSON.parse(res.stdout);
            if (parsed.terminal) {
              await hc(["label", parsed.terminal, "harness.role=coordinator"]);
            }
          } catch {
            // ignore JSON parse errors
          }
        }
        this.showCoordLauncher = false;
        run("layout.show", { id: "coord-col" });
        notify({ title: "Coordinator started", body: `${coordName} (${this.coordAgent})`, level: "success" });
      } catch (err) {
        notify({ title: "Failed to start Coordinator", body: String(err), level: "error" });
      } finally {
        this.startingCoord = false;
        cx.notify();
      }
    });
  }

  spawnWorker(cx) {
    const rawName = this.nameInput.value().trim();
    const name = sanitizeName(rawName);
    if (!name) {
      notify({ title: "Worker name is required", level: "warning" });
      return;
    }
    if (this.spawning) return;
    this.spawning = true;
    cx.notify();
    const cwd = this.spawnFolder || this.state.config.projectsRoot || home() + "/Project";
    const task = this.taskInput.value().trim();
    const args = [
      "spawn",
      "--name",
      name,
      "--cwd",
      cwd,
      "--agent",
      this.spawnAgent,
    ];
    if (task) args.push("--task", task);

    cx.spawn(async (cx) => {
      try {
        const res = await exec("herdr-harness", args, { timeout: 30000 });
        if (res.code === 0) {
          this.nameInput.set_value("");
          this.taskInput.set_value("");
          this.showSpawn = false;
          let spawnedAddr = null;
          let spawnedProject = cwd.split("/").pop() || "";
          try {
            const parsed = JSON.parse(res.stdout);
            spawnedAddr = parsed.worker?.address || parsed.hc?.address || null;
            spawnedProject = parsed.worker?.project || spawnedProject;
          } catch {
            // ignore
          }
          await this.loadData();
          if (spawnedAddr) {
            openLiveWorker({ name, address: spawnedAddr, project: spawnedProject, live: true });
          } else {
            setShared("harness.selectedWorker", name);
            setShared("harness.tab", "workers");
          }
          notify({ title: "Worker started", body: `${name} (${this.spawnAgent})`, level: "success" });
        } else {
          notify({ title: "Failed to spawn worker", body: (res.stderr || res.stdout || "").slice(0, 180), level: "error" });
        }
      } catch (err) {
        notify({ title: "Failed to spawn worker", body: String(err), level: "error" });
      } finally {
        this.spawning = false;
        cx.notify();
      }
    });
  }

  getProcessList(allTerms, coord, workers) {
    const coordAddr = coord ? coord.address : null;
    const live = allTerms.filter((t) => !t.state || t.state === "live");
    const liveWorkerAddrs = new Set(workers.filter((w) => w.live).map((w) => w.address));
    const workerByAddr = new Map(workers.filter((w) => w.live).map((w) => [w.address, w]));
    const trackedProcs = this.state.processes || {};
    const list = [];

    for (const term of live) {
      if (coordAddr && term.address === coordAddr) continue;
      if (liveWorkerAddrs.has(term.address)) continue;
      const isProc =
        term.labels?.["harness.role"] === "process" ||
        (term.parent && liveWorkerAddrs.has(term.parent)) ||
        (coordAddr && term.parent === coordAddr && !term.program?.agent) ||
        (term.name && Boolean(trackedProcs[term.name]));
      if (!isProc) continue;
      const meta = (term.name && trackedProcs[term.name]) || {};
      const parentWorker = term.parent ? workerByAddr.get(term.parent) : null;
      const parentName = parentWorker
        ? parentWorker.name
        : coordAddr && term.parent === coordAddr
        ? coord.name || this.state.config.coordinatorName || "Sir RWA"
        : "";
      const project =
        term.labels?.["harness.project"] ||
        meta.project ||
        (term.cwd ? term.cwd.split("/").pop() : "");
      const cmd = term.labels?.["harness.cmd"] || meta.cmd || "";
      const cleanTitle =
        term.title && term.title !== term.address && !/^t[0-9a-f]+$/i.test(term.title)
          ? term.title
          : "";
      const programName = term.program?.name || "";
      list.push({
        key: term.address,
        name: term.name || meta.name || term.address,
        address: term.address,
        project,
        cmd: cmd || cleanTitle || programName,
        cwd: term.cwd || meta.cwd || "",
        parentName,
        live: true,
      });
    }

    return list.sort((a, b) => termNum(b.address) - termNum(a.address));
  }

  startProcess(cx) {
    if (this.startingProc) return;
    this.startingProc = true;
    cx.notify();
    const activeAddr = shared("harness.activeWorkerAddr") || null;
    const activeTerm = activeAddr ? terminals().find((x) => x.address === activeAddr) : null;
    const cwd = activeTerm?.cwd || this.state.config.projectsRoot || home() + "/Project";
    const args = ["process", "start", "--cwd", cwd];

    cx.spawn(async (cx2) => {
      try {
        const res = await exec("herdr-harness", args, { timeout: 30000 });
        if (res.code === 0) {
          let started = null;
          try {
            started = JSON.parse(res.stdout)?.process || null;
          } catch {
            // ignore
          }
          await this.loadData();
          if (started?.address) {
            openLiveProcess({
              name: started.name || started.address,
              address: started.address,
              project: started.project || "",
            });
            run("pane.focus", { terminal: started.address });
          }
        } else {
          notify({
            title: "Failed to start process",
            body: (res.stderr || res.stdout || "").slice(0, 180),
            level: "error",
          });
        }
      } catch (err) {
        notify({ title: "Failed to start process", body: String(err), level: "error" });
      } finally {
        this.startingProc = false;
        cx2.notify();
      }
    });
  }

  statusDot(t, status, size = 7) {
    if (status === "working") {
      return svg("mods/workspace-chrome/spinner.svg")
        .size(size + 3)
        .flex_none()
        .text_color(t.working)
        .spin(900);
    }
    return div()
      .size(size)
      .flex_none()
      .rounded(size)
      .bg(t[status] || t.dim);
  }

  render() {
    const t = theme();
    const allTerms = terminals();
    const liveAgents = agents();
    const coord = this.findCoordinator(allTerms, liveAgents);
    const workers = this.getWorkerList(allTerms, coord);
    const processes = this.getProcessList(allTerms, coord, workers);
    const liveWorkerCount = workers.filter((w) => w.live).length;
    const maxWorkers = this.state.config.maxWorkers || 20;
    const pendingInbox = (this.state.inbox || []).filter((i) => i.status !== "answered").length;
    const blockedWorkers = workers.filter((w) => w.live && w.status === "blocked").length;
    const totalBadge = pendingInbox + blockedWorkers;
    const selectedWorker = shared("harness.selectedWorker") || null;
    const selectedProcess = shared("harness.selectedProcess") || null;
    const coordName = this.state.config.coordinatorName || "Sir RWA";
    const activeSpace = spaces().find((s) => s.active);
    const coordOnline = Boolean(coord);
    const coordStatus = coord?.status || "idle";

    // Merge agent status fallback if coord matches liveAgents
    const coordAgentInfo = coord ? liveAgents.find((a) => a.address === coord.address) : null;
    const finalCoordStatus = coordAgentInfo?.status || coordStatus;

    return v_flex()
      .id("harness-sidebar")
      .size_full()
      .min_w(0)
      .bg(t.chrome)
      .text_color(t.foreground)
      .pt(38)
      .pb(10)
      .px(10)
      .gap(10)
      // Header
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .px(4)
          .child(
            h_flex()
              .id("harness-sb-board")
              .gap(7)
              .items_center()
              .text_color(!selectedWorker ? t.foreground : t.muted)
              .cursor_pointer()
              .hover((s) => s.text_color(t.foreground))
              .tooltip("Home")
              .on_click(() => {
                returnToBoard();
              })
              .child(
                svg("mods/harness-sidebar/home.svg")
                  .size(15)
                  .flex_none()
                  .text_color(!selectedWorker ? t.accent : t.dim)
              )
              .child(div().text_size(13.5).font_semibold().child("Harness"))
              .when(totalBadge > 0, (el) =>
                el.child(
                  div()
                    .px(5)
                    .h(16)
                    .flex()
                    .items_center()
                    .rounded(4)
                    .bg(blockedWorkers > 0 ? t.blocked : t.accent)
                    .text_size(10)
                    .font_semibold()
                    .text_color(t.accent_foreground)
                    .child(String(totalBadge))
                )
              )
          )
          .child(
            div()
              .id("harness-sb-toggle-coord")
              .h(24)
              .px(4)
              .flex()
              .items_center()
              .text_size(11)
              .text_color(t.dim)
              .cursor_pointer()
              .hover((s) => s.text_color(t.foreground))
              .tooltip("Show / hide Coordinator panel")
              .on_click(() => run("layout.toggle", { id: "coord-col" }))
              .child("Panel")
          )
      )
      // Koordinator section
      .child(
        v_flex()
          .gap(6)
          .child(
            div()
              .px(4)
              .text_size(10.5)
              .font_semibold()
              .text_color(t.dim)
              .child("COORDINATOR")
          )
          .child(
            v_flex()
              .id("harness-sb-coord-card")
              .p(10)
              .gap(6)
              .rounded(4)
              .bg(t.surface)
              .border_1()
              .border_color(coordOnline ? t.border : t.input)
              .when(coordOnline, (el) =>
                el
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover))
                  .on_click(() => {
                    if (coordAgentInfo?.tab) {
                      run("tab.select", { id: coordAgentInfo.tab });
                    }
                    run("layout.show", { id: "coord-col" });
                    run("pane.focus", { terminal: coord.address });
                  })
              )
              .child(
                h_flex()
                  .items_center()
                  .justify_between()
                  .gap(6)
                  .child(
                    h_flex()
                      .gap(7)
                      .items_center()
                      .min_w(0)
                      .child(this.statusDot(t, coordOnline ? finalCoordStatus : "idle", 8))
                      .child(
                        div()
                          .text_size(13)
                          .font_semibold()
                          .truncate()
                          .child(coord?.name || coordName)
                      )
                  )
                  .child(
                    h_flex()
                      .gap(6)
                      .items_center()
                      .child(
                        div()
                          .text_size(10.5)
                          .text_color(coordOnline ? t[finalCoordStatus] || t.muted : t.dim)
                          .child(coordOnline ? STATUS_LABEL[finalCoordStatus] || "Active" : "Offline")
                      )
                      .when(coordOnline, (el) =>
                        el.child(
                          div()
                            .id("harness-sb-coord-switch")
                            .px(3)
                            .h(18)
                            .flex()
                            .items_center()
                            .text_size(10.5)
                            .text_color(this.showCoordLauncher ? t.accent : t.dim)
                            .cursor_pointer()
                            .hover((s) => s.text_color(t.foreground))
                            .on_click((_e, cx) => {
                              cx.stop_propagation();
                              this.showCoordLauncher = !this.showCoordLauncher;
                              cx.notify();
                            })
                            .child(this.showCoordLauncher ? "Close" : "Switch")
                        )
                      )
                  )
              )
              .when(coordOnline, (el) =>
                el.child(
                  div()
                    .text_size(11)
                    .text_color(t.dim)
                    .truncate()
                    .child(`${coord.address} · ${activeSpace?.name || "Space"}`)
                )
              )
              .when(!coordOnline || this.showCoordLauncher, (el) =>
                el
                  .child(
                    h_flex()
                      .gap(8)
                      .flex_wrap()
                      .children(
                        ["agy", "codex", "opencode"].map((ag) =>
                          div()
                            .id(`harness-coord-ag-${ag}`)
                            .h(21)
                            .flex()
                            .items_center()
                            .text_size(10.8)
                            .when(this.coordAgent === ag, (el) => el.font_semibold())
                            .text_color(this.coordAgent === ag ? t.accent : t.dim)
                            .cursor_pointer()
                            .hover((s) => s.text_color(t.foreground))
                            .on_click((_e, cx) => {
                              cx.stop_propagation();
                              this.coordAgent = ag;
                              cx.notify();
                            })
                            .child(ag)
                        )
                      )
                  )
                  .child(
                    h_flex()
                      .id("harness-sb-start-coord")
                      .h(26)
                      .items_center()
                      .justify_center()
                      .text_size(11.8)
                      .font_semibold()
                      .text_color(t.accent)
                      .cursor_pointer()
                      .hover((s) => s.opacity(0.8))
                      .on_click((_e, cx) => {
                        cx.stop_propagation();
                        this.startCoordinator(cx);
                      })
                      .child(this.startingCoord ? "Starting..." : "Start Coordinator")
                  )
              )
          )
      )
      // Workers header
      .child(
        h_flex()
          .px(4)
          .pt(4)
          .items_center()
          .justify_between()
          .child(
            div()
              .text_size(10.5)
              .font_semibold()
              .text_color(t.dim)
              .child(`WORKERS (${liveWorkerCount} / ${maxWorkers})`)
          )
          .child(
            div()
              .id("harness-sb-add-worker-btn")
              .px(2)
              .h(20)
              .flex()
              .items_center()
              .text_size(11)
              .text_color(this.showSpawn ? t.accent : t.dim)
              .cursor_pointer()
              .hover((s) => s.text_color(t.foreground))
              .on_click((_e, cx) => {
                this.showSpawn = !this.showSpawn;
                cx.notify();
              })
              .child(this.showSpawn ? "Cancel" : "+ New")
          )
      )
      // Inline spawn form
      .when(this.showSpawn, (el) =>
        el.child(
          v_flex()
            .p(8)
            .gap(6)
            .rounded(4)
            .bg(t.surface)
            .border_1()
            .border_color(t.accent)
            .child(
              Input.new(this.nameInput)
                .h(28)
                .px(8)
                .rounded(3)
                .border_1()
                .border_color(t.input)
                .bg(t.background)
                .text_size(11.8)
                .text_color(t.foreground)
            )
            .child(
              h_flex()
                .gap(4)
                .items_center()
                .child(
                  div()
                    .flex_1()
                    .min_w(0)
                    .h(26)
                    .px(7)
                    .flex()
                    .items_center()
                    .rounded(3)
                    .bg(t.background)
                    .border_1()
                    .border_color(t.border)
                    .text_size(11)
                    .text_color(t.muted)
                    .truncate()
                    .child(this.spawnFolder ? this.spawnFolder.split("/").pop() : "Select folder...")
                )
                .child(
                  div()
                    .id("harness-sb-pick-folder")
                    .h(26)
                    .px(4)
                    .flex()
                    .items_center()
                    .text_size(11)
                    .text_color(t.muted)
                    .cursor_pointer()
                    .hover((s) => s.text_color(t.foreground))
                    .on_click((_e, cx) => {
                      cx.spawn(async (cx) => {
                        const dir = await pickFolder({ prompt: "Select project folder" });
                        if (dir) this.spawnFolder = dir;
                        cx.notify();
                      });
                    })
                    .child("Folder")
                )
            )
            .child(
              h_flex()
                .gap(8)
                .flex_wrap()
                .children(
                  AGENT_OPTIONS.map((ag) =>
                    div()
                      .id(`harness-sp-ag-${ag}`)
                      .h(20)
                      .flex()
                      .items_center()
                      .text_size(10.4)
                      .when(this.spawnAgent === ag, (el) => el.font_semibold())
                      .text_color(this.spawnAgent === ag ? t.accent : t.dim)
                      .cursor_pointer()
                      .hover((s) => s.text_color(t.foreground))
                      .on_click((_e, cx) => {
                        this.spawnAgent = ag;
                        cx.notify();
                      })
                      .child(ag)
                  )
                )
            )
            .child(
              Input.new(this.taskInput)
                .h(28)
                .px(8)
                .rounded(3)
                .border_1()
                .border_color(t.input)
                .bg(t.background)
                .text_size(11.5)
                .text_color(t.foreground)
            )
            .child(
              h_flex()
                .id("harness-sb-spawn-go")
                .h(26)
                .items_center()
                .justify_center()
                .text_size(11.5)
                .font_semibold()
                .text_color(t.accent)
                .cursor_pointer()
                .hover((s) => s.opacity(0.8))
                .on_click((_e, cx) => this.spawnWorker(cx))
                .child(this.spawning ? "Starting..." : "Start Worker")
            )
        )
      )
      // Worker list (NO close buttons!)
      .child(
        v_flex()
          .id("harness-sb-worker-scroll")
          .flex_1()
          .min_h(0)
          .gap(4)
          .overflow_y_scrollbar()
          .when(workers.length === 0, (el) =>
            el.child(
              div()
                .px(8)
                .py(14)
                .rounded(4)
                .bg(t.surface)
                .text_size(11.5)
                .text_color(t.dim)
                .child("No workers yet. Ask Coordinator or click + New.")
            )
          )
          .children(
            workers.map((w) => {
              const active = selectedWorker === w.name;
              const stColor = w.live ? t[w.status] || t.muted : t.dim;
              const sub = w.live
                ? [w.project, STATUS_LABEL[w.status] || w.status].filter(Boolean).join(" · ")
                : [w.project, "Offline"].filter(Boolean).join(" · ");
              return h_flex()
                .id(`harness-sb-w-${w.key}`)
                .px(9)
                .py(7)
                .gap(8)
                .items_center()
                .rounded(4)
                .bg(active ? t.selected : t.chrome)
                .cursor_pointer()
                .hover((s) => s.bg(active ? t.selected : t.hover))
                .on_click(() => {
                  if (w.live && w.address) {
                    openLiveWorker(w);
                  } else {
                    returnToBoard();
                    setShared("harness.selectedWorker", w.name);
                    setShared("harness.tab", "workers");
                  }
                })
                .child(this.statusDot(t, w.live ? w.status : "idle", 7))
                .child(
                  v_flex()
                    .flex_1()
                    .min_w(0)
                    .gap(1)
                    .child(
                      div()
                        .text_size(12.2)
                        .font_medium()
                        .text_color(w.live ? t.foreground : t.muted)
                        .truncate()
                        .child(w.name)
                    )
                    .child(
                      div()
                        .text_size(10.5)
                        .text_color(w.status === "blocked" && w.live ? t.blocked : stColor)
                        .truncate()
                        .child(sub || (w.live ? "Active" : "Offline"))
                    )
                );
            })
          )
      )
      // Running processes header
      .child(
        h_flex()
          .px(4)
          .pt(6)
          .border_t(1)
          .border_color(t.border)
          .items_center()
          .justify_between()
          .child(
            div()
              .text_size(10.5)
              .font_semibold()
              .text_color(t.dim)
              .child(`PROCESSES (${processes.length})`)
          )
          .child(
            div()
              .id("harness-sb-add-proc-btn")
              .px(2)
              .h(20)
              .flex()
              .items_center()
              .text_size(11)
              .text_color(this.startingProc ? t.accent : t.dim)
              .cursor_pointer()
              .hover((s) => s.text_color(t.foreground))
              .on_click((_e, cx) => this.startProcess(cx))
              .child(this.startingProc ? "Starting..." : "+ New")
          )
      )
      // Running processes list
      .child(
        v_flex()
          .id("harness-sb-proc-scroll")
          .flex_none()
          .max_h(220)
          .gap(4)
          .overflow_y_scrollbar()
          .when(processes.length === 0, (el) =>
            el.child(
              div()
                .px(4)
                .py(6)
                .text_size(11)
                .text_color(t.dim)
                .child("No running processes")
            )
          )
          .children(
            processes.map((p) => {
              const active = selectedProcess === p.address;
              const sub = [p.project, p.cmd || p.parentName].filter(Boolean).join(" · ");
              return h_flex()
                .id(`harness-sb-p-${p.address}`)
                .px(9)
                .py(6)
                .gap(8)
                .items_center()
                .rounded(4)
                .bg(active ? t.selected : t.chrome)
                .cursor_pointer()
                .hover((s) => s.bg(active ? t.selected : t.hover))
                .on_click(() => openLiveProcess(p))
                .child(div().size(7).flex_none().rounded(4).bg(t.done))
                .child(
                  v_flex()
                    .flex_1()
                    .min_w(0)
                    .gap(1)
                    .child(
                      div()
                        .text_size(12)
                        .font_medium()
                        .text_color(t.foreground)
                        .truncate()
                        .child(p.name)
                    )
                    .when(Boolean(sub), (e2) =>
                      e2.child(
                        div()
                          .text_size(10.5)
                          .text_color(t.dim)
                          .truncate()
                          .child(sub)
                      )
                    )
                );
            })
          )
      );
  }
}
