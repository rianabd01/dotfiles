// Herdr Harness Board: Inbox, Tasks, Kanban, Stats, and Workers.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import {
  exec,
  agents,
  terminals,
  run,
  theme,
  shared,
  setShared,
  layout,
  home,
  checking,
  watchFolder,
  readTextFile,
  notify,
} from "herdr";

const TABS = [
  { id: "inbox", label: "Inbox" },
  { id: "tasks", label: "Tasks" },
  { id: "kanban", label: "Kanban" },
  { id: "stats", label: "Stats" },
  { id: "workers", label: "Workers" },
];

const KANBAN_COLS = [
  { id: "queue", label: "Queue" },
  { id: "working", label: "Working" },
  { id: "blocked", label: "Needs Input" },
  { id: "done", label: "Done" },
];

const STATUS_LABEL = {
  queue: "Queue",
  working: "Working",
  blocked: "Needs Input",
  done: "Done",
  idle: "Idle",
};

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
    history: [],
  };
}

function fmtTokens(n) {
  const v = Number(n || 0);
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}K`;
  return String(Math.round(v));
}

function fmtTime(iso) {
  if (!iso) return "";
  try {
    const d = new Date(iso);
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    const mon = String(d.getMonth() + 1).padStart(2, "0");
    return `${day}/${mon} ${hh}:${mm}`;
  } catch {
    return "";
  }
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

export default class HarnessBoard extends View {
  init(_props, cx) {
    this.state = defaultState();
    this.stats = null;
    this.loadingStats = false;
    this.showAnswered = false;
    this.taskFilter = "all";
    this.addingTask = false;
    this.selectedTaskId = null;
    this.replyInboxId = null;
    this.confirmCloseWorker = null;
    this.sending = false;
    this.watch = null;

    // Reusable InputState instances created in init (never in render)
    this.inboxInput = InputState.new({
      placeholder: "Write a new idea or question to Inbox (Enter to send to Sir RWA)...",
    });
    this.replyInput = InputState.new({ placeholder: "Write a custom reply (Enter to send)..." });
    this.taskTitleInput = InputState.new({ placeholder: "New task title..." });
    this.taskProjectInput = InputState.new({
      placeholder: "Project (optional, e.g. ai-services)",
    });
    this.taskNoteInput = InputState.new({
      placeholder: "Details / notes / instructions (optional)...",
    });
    this.kanbanPromptInput = InputState.new({
      placeholder: "Send follow-up instructions to Sir RWA (Enter to send)...",
    });
    this.workerCmdInput = InputState.new();

    // Wire Enter key submit handlers for every input
    this.inboxInput.on("submit", (_e, cx2) => this.addInboxItem(cx2));
    this.replyInput.on("submit", (_e, cx2) => {
      if (this.replyInboxId) this.answerInbox(cx2, this.replyInboxId, this.replyInput.value());
    });
    this.taskTitleInput.on("submit", (_e, cx2) => this.addManualTask(cx2, false));
    this.taskNoteInput.on("submit", (_e, cx2) => this.addManualTask(cx2, false));
    this.kanbanPromptInput.on("submit", (_e, cx2) => {
      const txt = this.kanbanPromptInput.value().trim();
      if (!txt || !this.selectedTaskId) return;
      const task = (this.state.tasks || []).find((x) => x.id === this.selectedTaskId);
      const label = task ? `"${task.title}"${task.worker ? ` (worker: ${task.worker})` : ""}` : this.selectedTaskId;
      this.sendToCoordinator(cx2, `Regarding task ${label}: ${txt}`, "Instructions sent");
      this.kanbanPromptInput.set_value("");
    });
    this.workerCmdInput.on("submit", (_e, cx2) => {
      const selName = shared("harness.selectedWorker");
      const txt = this.workerCmdInput.value().trim();
      if (!selName || !txt) return;
      this.sendToCoordinator(cx2, `Regarding worker "${selName}": ${txt}`, "Sent to Sir RWA");
      this.workerCmdInput.set_value("");
    });

    if (checking()) return;

    this.startWatch(cx);
    cx.spawn(async (cx) => {
      await this.loadState();
      cx.notify();
      await this.loadStats();
      cx.notify();
    });
  }

  startWatch(cx) {
    const dir = home() + "/.config/herdr-app/harness";
    cx.spawn(async (cx) => {
      for (;;) {
        try {
          this.watch = watchFolder(dir);
          const changed = await this.watch;
          if (!changed || !changed.length) break;
          await this.loadState();
          cx.notify();
        } catch {
          break;
        }
      }
    });
  }

  async loadState() {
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
          history: Array.isArray(parsed.history) ? parsed.history : [],
        };
      }
    } catch {
      // keep previous
    }
  }

  async loadStats() {
    if (this.loadingStats) return;
    this.loadingStats = true;
    try {
      const res = await exec("herdr-harness", ["stats"], { timeout: 20000 });
      if (res.code === 0 && res.stdout) {
        this.stats = JSON.parse(res.stdout);
      }
    } catch {
      // ignore
    } finally {
      this.loadingStats = false;
    }
  }

  refreshAll(cx) {
    cx.spawn(async (cx) => {
      await this.loadState();
      cx.notify();
      await this.loadStats();
      cx.notify();
    });
  }

  findCoordinator(allTerms, liveAgents = []) {
    const coordName = (this.state.config.coordinatorName || "Sir RWA").toLowerCase();
    const coordNames = new Set([
      coordName,
      coordName.replace(/\s+/g, "-"),
      "sir-rwa",
      "sir rwa",
      "coordinator",
    ]);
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

  getAllWorkers(allTerms, liveAgents = []) {
    const coord = this.findCoordinator(allTerms, liveAgents);
    const coordAddr = coord ? coord.address : null;
    const live = allTerms.filter((t) => !t.state || t.state === "live");
    const tracked = this.state.workers || {};
    const map = new Map();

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
        name: key,
        address: term.address,
        project: term.labels?.["harness.project"] || meta.project || "",
        cwd: term.cwd || meta.cwd || "",
        agent: meta.agent || term.program?.key || "agent",
        status: term.status || meta.status || "idle",
        live: true,
        currentPrompt: meta.currentPrompt || "",
        history: Array.isArray(meta.history) ? meta.history : [],
      });
    }

    for (const [k, meta] of Object.entries(tracked)) {
      if (!map.has(k)) {
        map.set(k, {
          name: meta.name || k,
          address: meta.address || "",
          project: meta.project || "",
          cwd: meta.cwd || "",
          agent: meta.agent || "agent",
          status: meta.status || "idle",
          live: false,
          currentPrompt: meta.currentPrompt || "",
          history: Array.isArray(meta.history) ? meta.history : [],
        });
      }
    }

    return Array.from(map.values());
  }

  buildKanbanCards(allWorkers) {
    const cards = [];
    const seenWorkers = new Set();

    for (const task of this.state.tasks || []) {
      cards.push({
        id: task.id,
        title: task.title,
        project: task.project,
        worker: task.worker,
        status: KANBAN_COLS.some((c) => c.id === task.status) ? task.status : "queue",
        prompt: task.prompt,
        notes: Array.isArray(task.notes) ? task.notes : [],
        updatedAt: task.updatedAt,
        isLiveWorker: false,
      });
      if (task.worker) seenWorkers.add(task.worker);
    }

    for (const w of allWorkers) {
      if (!w.live || seenWorkers.has(w.name)) continue;
      const col =
        w.status === "working"
          ? "working"
          : w.status === "blocked"
          ? "blocked"
          : w.status === "done"
          ? "done"
          : "queue";
      cards.push({
        id: `w:${w.name}`,
        title: w.name,
        project: w.project,
        worker: w.name,
        status: col,
        prompt: w.currentPrompt || `Worker live (${w.address})`,
        notes: (w.history || []).slice(-5).map((h) => ({ at: h.at, from: h.type, text: h.text })),
        updatedAt: null,
        isLiveWorker: true,
        address: w.address,
      });
    }
    return cards;
  }

  async sendCoordAsync(message, okTitle) {
    if (!message.trim()) return false;
    try {
      const res = await exec("herdr-harness", ["send-coordinator", "--message", message], {
        timeout: 20000,
      });
      const parsed = res.stdout ? JSON.parse(res.stdout) : {};
      if (parsed.ok) {
        notify({
          title: okTitle || "Sent to Sir RWA",
          body: `${parsed.name || "Sir RWA"} (${parsed.terminal || ""})`,
          level: "success",
        });
        await this.loadState();
        return true;
      }
      notify({
        title: "Sir RWA is offline",
        body: parsed.error || "Start Sir RWA from the sidebar first.",
        level: "warning",
      });
      return false;
    } catch (err) {
      notify({ title: "Failed to send", body: String(err), level: "error" });
      return false;
    }
  }

  sendToCoordinator(cx, message, okTitle) {
    if (!message.trim()) return;
    cx.spawn(async (cx2) => {
      await this.sendCoordAsync(message, okTitle);
      cx2.notify();
    });
  }

  addInboxItem(cx) {
    const title = this.inboxInput.value().trim();
    if (!title || this.sending) return;
    this.sending = true;
    cx.notify();
    cx.spawn(async (cx2) => {
      try {
        const res = await exec(
          "herdr-harness",
          ["inbox", "add", "--title", title, "--source", "manual", "--status", "waiting_enrichment"],
          { timeout: 15000 }
        );
        if (res.code === 0) {
          const parsed = JSON.parse(res.stdout);
          const id = parsed.item?.id;
          this.inboxInput.set_value("");
          await this.loadState();
          cx2.notify();
          if (id) {
            const msg = [
              `[INBOX NEW #${id}]`,
              `Title: ${title}`,
              `Analyze this inbox item, choose the right project/worker, then update it with clickable options:`,
              `herdr-harness inbox update ${id} --context "<concise context>" --worker "<worker-name>" --options "Start now|Plan first|Defer" --status pending`,
            ].join("\n");
            await this.sendCoordAsync(msg, "Inbox sent to Sir RWA");
          }
        }
      } catch (err) {
        notify({ title: "Failed to add Inbox item", body: String(err), level: "error" });
      } finally {
        this.sending = false;
        cx2.notify();
      }
    });
  }

  answerInbox(cx, id, choice) {
    if (!id || !choice.trim()) return;
    cx.spawn(async (cx2) => {
      try {
        const res = await exec("herdr-harness", ["inbox", "answer", id, "--choice", choice.trim()], {
          timeout: 20000,
        });
        if (res.code === 0) {
          const parsed = JSON.parse(res.stdout);
          this.replyInboxId = null;
          this.replyInput.set_value("");
          await this.loadState();
          if (parsed.coordinator?.ok) {
            notify({ title: "Choice sent to Sir RWA", body: choice, level: "success" });
          } else {
            notify({
              title: "Answer saved",
              body: "Sir RWA is offline; saved in Inbox.",
              level: "warning",
            });
          }
        }
      } catch (err) {
        notify({ title: "Failed to answer Inbox", body: String(err), level: "error" });
      }
      cx2.notify();
    });
  }

  deleteInbox(cx, id) {
    cx.spawn(async (cx2) => {
      try {
        await exec("herdr-harness", ["inbox", "delete", id], { timeout: 15000 });
        if (this.replyInboxId === id) this.replyInboxId = null;
        await this.loadState();
        notify({ title: "Inbox item deleted", level: "info" });
      } catch (err) {
        notify({ title: "Failed to delete Inbox item", body: String(err), level: "error" });
      }
      cx2.notify();
    });
  }

  addManualTask(cx, dispatchNow = false) {
    const title = this.taskTitleInput.value().trim();
    if (!title) {
      notify({ title: "Task title is required", level: "warning" });
      return;
    }
    if (this.addingTask) return;
    this.addingTask = true;
    const project = this.taskProjectInput.value().trim();
    const prompt = this.taskNoteInput.value().trim();
    cx.notify();

    cx.spawn(async (cx2) => {
      try {
        const args = ["task", "add", "--title", title, "--status", "queue"];
        if (project) args.push("--project", project);
        if (prompt) args.push("--prompt", prompt);
        const res = await exec("herdr-harness", args, { timeout: 15000 });
        if (res.code === 0) {
          const parsed = JSON.parse(res.stdout);
          const taskId = parsed.task?.id;
          this.taskTitleInput.set_value("");
          this.taskProjectInput.set_value("");
          this.taskNoteInput.set_value("");
          if (dispatchNow && taskId) {
            const msg = [
              `[RUN TASK #${taskId}]`,
              `Title: ${title}`,
              project ? `Project: ${project}` : null,
              prompt ? `Details: ${prompt}` : null,
              `Please delegate to the appropriate worker and update the task status via herdr-harness.`,
            ]
              .filter(Boolean)
              .join("\n");
            const sent = await this.sendCoordAsync(msg, "Task sent to Sir RWA");
            if (sent) {
              await exec("herdr-harness", ["task", "update", taskId, "--status", "working"], { timeout: 15000 });
            }
          } else {
            notify({ title: "Task added", body: title, level: "success" });
          }
          await this.loadState();
        }
      } catch (err) {
        notify({ title: "Failed to add task", body: String(err), level: "error" });
      } finally {
        this.addingTask = false;
        cx2.notify();
      }
    });
  }

  dispatchTask(cx, task) {
    cx.spawn(async (cx2) => {
      const msg = [
        `[RUN TASK #${task.id}]`,
        `Title: ${task.title}`,
        task.project ? `Project: ${task.project}` : null,
        task.prompt ? `Details: ${task.prompt}` : null,
        `Delegate to the appropriate worker and update the task status via herdr-harness.`,
      ]
        .filter(Boolean)
        .join("\n");
      const sent = await this.sendCoordAsync(msg, "Task sent to Sir RWA");
      if (sent) {
        await exec("herdr-harness", ["task", "update", task.id, "--status", "working"], { timeout: 15000 });
      }
      await this.loadState();
      cx2.notify();
    });
  }

  updateTaskStatus(cx, id, status) {
    cx.spawn(async (cx2) => {
      try {
        await exec("herdr-harness", ["task", "update", id, "--status", status], { timeout: 15000 });
        await this.loadState();
      } catch (err) {
        notify({ title: "Failed to update status", body: String(err), level: "error" });
      }
      cx2.notify();
    });
  }

  deleteTask(cx, id) {
    cx.spawn(async (cx2) => {
      try {
        await exec("herdr-harness", ["task", "delete", id], { timeout: 15000 });
        if (this.selectedTaskId === id) this.selectedTaskId = null;
        await this.loadState();
        notify({ title: "Task deleted", level: "info" });
      } catch (err) {
        notify({ title: "Failed to delete task", body: String(err), level: "error" });
      }
      cx2.notify();
    });
  }

  taskToInbox(cx, task) {
    cx.spawn(async (cx2) => {
      try {
        const args = [
          "inbox",
          "add",
          "--title",
          task.title,
          "--source",
          "manual",
          "--options",
          "Start now|Plan first|Defer",
          "--status",
          "pending",
        ];
        if (task.project) args.push("--project", task.project);
        if (task.prompt) args.push("--context", task.prompt);
        const res = await exec("herdr-harness", args, { timeout: 15000 });
        if (res.code === 0) {
          await this.loadState();
          notify({ title: "Added to Inbox", body: task.title, level: "success" });
        }
      } catch (err) {
        notify({ title: "Failed to add to Inbox", body: String(err), level: "error" });
      }
      cx2.notify();
    });
  }

  closeWorker(cx, w) {
    cx.spawn(async (cx2) => {
      try {
        const tree = JSON.parse(JSON.stringify(layout()));
        const liveTerm = findNode(tree, "worker-live-term");
        if (liveTerm && w.address && liveTerm.content?.terminal === w.address) {
          setWorkerLiveTerm(tree, { mod: "harness-worker-bar", props: { placeholder: true } });
          const stack = findNode(tree, "center-stack");
          if (stack) stack.active = "board";
          run("layout.set", { layout: tree });
        }
        if (w.live && w.address) {
          run("terminal.kill", { terminal: w.address });
        }
        const args = ["worker", "close", "--name", w.name];
        if (w.address) args.push("--address", w.address);
        await exec("herdr-harness", args, { timeout: 15000 });
        this.confirmCloseWorker = null;
        setShared("harness.activeKind", null);
        setShared("harness.selectedWorker", null);
        setShared("harness.selectedProcess", null);
        setShared("harness.activeWorkerAddr", null);
        setShared("harness.activeWorkerProject", null);
        setShared("harness.changesCount", null);
        await this.loadState();
        notify({ title: "Worker closed", body: w.name, level: "info" });
      } catch (err) {
        notify({ title: "Failed to close worker", body: String(err), level: "error" });
      }
      cx2.notify();
    });
  }

  pill(t, text, bgColor, textColor) {
    return div()
      .flex_none()
      .px(7)
      .h(20)
      .flex()
      .items_center()
      .rounded(3)
      .bg(bgColor)
      .text_size(10.5)
      .font_medium()
      .text_color(textColor)
      .child(text);
  }

  btn(t, id, label, onClick, opts = {}) {
    const primary = Boolean(opts.primary);
    const accent = Boolean(opts.accent);
    const danger = Boolean(opts.danger);
    return h_flex()
      .id(id)
      .h(opts.h || 24)
      .px(4)
      .flex_none()
      .items_center()
      .justify_center()
      .text_size(opts.textSize || 11.8)
      .when(primary || accent || danger, (el) => el.font_semibold())
      .when(!primary && !accent && !danger, (el) => el.font_medium())
      .text_color(
        primary
          ? t.accent
          : danger
          ? t.blocked
          : accent
          ? t.foreground
          : t.muted
      )
      .cursor_pointer()
      .hover((s) =>
        primary || danger ? s.opacity(0.8) : s.text_color(t.foreground)
      )
      .on_click(onClick)
      .child(label);
  }

  renderInbox(t) {
    const all = this.state.inbox || [];
    const items = this.showAnswered ? all : all.filter((i) => i.status !== "answered");
    const openCount = all.filter((i) => i.status !== "answered").length;

    return v_flex()
      .size_full()
      .gap(12)
      .child(
        h_flex()
          .gap(8)
          .items_center()
          .p(10)
          .rounded(4)
          .bg(t.surface)
          .border_1()
          .border_color(t.border)
          .child(
            Input.new(this.inboxInput)
              .flex_1()
              .h(34)
              .px(10)
              .rounded(3)
              .border_1()
              .border_color(t.input)
              .bg(t.background)
              .text_size(12.5)
              .text_color(t.foreground)
          )
          .child(
            this.btn(
              t,
              "harness-inb-submit",
              this.sending ? "Sending..." : "Send to Sir RWA",
              (_e, cx) => this.addInboxItem(cx),
              { primary: true, h: 34, px: 14 }
            )
          )
      )
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .child(div().text_size(12).text_color(t.muted).child(`${openCount} item${openCount === 1 ? "" : "s"} pending`))
          .child(
            this.btn(
              t,
              "harness-inb-toggle-ans",
              this.showAnswered ? "Hide archive" : "Show archive",
              (_e, cx) => {
                this.showAnswered = !this.showAnswered;
                cx.notify();
              },
              { h: 24, px: 9, textSize: 11 }
            )
          )
      )
      .child(
        v_flex()
          .id("harness-inb-list")
          .flex_1()
          .min_h(0)
          .gap(10)
          .overflow_y_scrollbar()
          .when(items.length === 0, (el) =>
            el.child(
              v_flex()
                .p(24)
                .gap(6)
                .items_center()
                .rounded(4)
                .bg(t.surface)
                .border_1()
                .border_color(t.border)
                .child(div().text_size(13.5).font_semibold().text_color(t.foreground).child("Inbox clear"))
                .child(
                  div()
                    .text_size(12)
                    .text_color(t.dim)
                    .child("Type an idea above and press Enter to send it to Sir RWA.")
                )
            )
          )
          .children(
            items.map((item) => {
              const waiting = item.status === "waiting_enrichment";
              const answered = item.status === "answered";
              const opts = Array.isArray(item.options) ? item.options : [];
              const customOpen = this.replyInboxId === item.id;
              return v_flex()
                .id(`harness-inb-card-${item.id}`)
                .p(14)
                .gap(8)
                .rounded(4)
                .bg(t.surface)
                .border_1()
                .border_color(waiting ? t.working : answered ? t.border : t.input)
                .child(
                  h_flex()
                    .items_center()
                    .justify_between()
                    .gap(8)
                    .child(
                      h_flex()
                        .gap(6)
                        .items_center()
                        .flex_wrap()
                        .when(Boolean(item.project), (el) =>
                          el.child(this.pill(t, item.project, t.raised, t.foreground))
                        )
                        .child(this.pill(t, String(item.source || "manual").toUpperCase(), t.background, t.muted))
                        .when(Boolean(item.targetWorker), (el) =>
                          el.child(this.pill(t, `→ ${item.targetWorker}`, t.accent + "20", t.accent))
                        )
                        .when(waiting, (el) =>
                          el.child(
                            h_flex()
                              .gap(5)
                              .items_center()
                              .px(7)
                              .h(20)
                              .rounded(3)
                              .bg(t.working + "22")
                              .child(svg("mods/workspace-chrome/spinner.svg").size(10).text_color(t.working).spin(900))
                              .child(div().text_size(10.5).text_color(t.working).child("Waiting for Sir RWA..."))
                          )
                        )
                        .when(answered, (el) =>
                          el.child(this.pill(t, `Answered: ${item.selectedOption || ""}`, t.done + "22", t.done))
                        )
                    )
                    .child(
                      h_flex()
                        .gap(6)
                        .items_center()
                        .child(div().text_size(10.5).text_color(t.dim).child(fmtTime(item.updatedAt || item.createdAt)))
                        .child(
                          this.btn(
                            t,
                            `harness-inb-del-${item.id}`,
                            "Delete",
                            (_e, cx) => this.deleteInbox(cx, item.id),
                            { h: 22, px: 7, textSize: 10.5 }
                          )
                        )
                    )
                )
                .child(div().text_size(13.5).font_semibold().text_color(t.foreground).child(item.title))
                .when(Boolean(item.context), (el) =>
                  el.child(div().text_size(12).text_color(t.muted).child(item.context))
                )
                .when(!answered && opts.length > 0, (el) =>
                  el.child(
                    h_flex()
                      .gap(6)
                      .flex_wrap()
                      .pt(2)
                      .children(
                        opts.map((opt, idx) =>
                          this.btn(
                            t,
                            `harness-inb-opt-${item.id}-${idx}`,
                            opt,
                            (_e, cx) => this.answerInbox(cx, item.id, opt),
                            { accent: idx === 0, h: 28, px: 11, textSize: 11.8 }
                          )
                        )
                      )
                  )
                )
                .when(!answered, (el) =>
                  el.child(
                    h_flex()
                      .gap(6)
                      .items_center()
                      .pt(2)
                      .when(!customOpen, (e2) =>
                        e2.child(
                          this.btn(
                            t,
                            `harness-inb-reply-open-${item.id}`,
                            "Custom reply...",
                            (_e, cx) => {
                              this.replyInboxId = item.id;
                              this.replyInput.set_value("");
                              cx.notify();
                            },
                            { h: 24, px: 9, textSize: 11 }
                          )
                        )
                      )
                      .when(customOpen, (e2) =>
                        e2
                          .child(
                            Input.new(this.replyInput)
                              .flex_1()
                              .h(28)
                              .px(8)
                              .rounded(3)
                              .border_1()
                              .border_color(t.input)
                              .bg(t.background)
                              .text_size(12)
                              .text_color(t.foreground)
                          )
                          .child(
                            this.btn(
                              t,
                              `harness-inb-reply-send-${item.id}`,
                              "Send",
                              (_e, cx) => this.answerInbox(cx, item.id, this.replyInput.value()),
                              { primary: true, h: 28 }
                            )
                          )
                      )
                  )
                );
            })
          )
      );
  }

  renderTasks(t) {
    const all = this.state.tasks || [];
    const filtered = all.filter((item) => {
      if (this.taskFilter === "all") return true;
      return item.status === this.taskFilter;
    });
    const countOf = (st) => all.filter((x) => x.status === st).length;

    return v_flex()
      .size_full()
      .gap(12)
      .child(
        v_flex()
          .p(12)
          .gap(8)
          .rounded(4)
          .bg(t.surface)
          .border_1()
          .border_color(t.border)
          .child(
            h_flex()
              .gap(8)
              .items_center()
              .child(
                Input.new(this.taskTitleInput)
                  .flex_1()
                  .h(32)
                  .px(10)
                  .rounded(3)
                  .border_1()
                  .border_color(t.input)
                  .bg(t.background)
                  .text_size(12.2)
                  .text_color(t.foreground)
              )
              .child(
                Input.new(this.taskProjectInput)
                  .w(210)
                  .h(32)
                  .px(10)
                  .rounded(3)
                  .border_1()
                  .border_color(t.input)
                  .bg(t.background)
                  .text_size(12)
                  .text_color(t.foreground)
              )
          )
          .child(
            h_flex()
              .gap(8)
              .items_center()
              .child(
                Input.new(this.taskNoteInput)
                  .flex_1()
                  .h(30)
                  .px(10)
                  .rounded(3)
                  .border_1()
                  .border_color(t.input)
                  .bg(t.background)
                  .text_size(11.8)
                  .text_color(t.foreground)
              )
              .child(
                this.btn(
                  t,
                  "harness-tsk-add",
                  this.addingTask ? "Saving..." : "Add Task",
                  (_e, cx) => this.addManualTask(cx, false),
                  { h: 30, px: 11, textSize: 11.6 }
                )
              )
              .child(
                this.btn(
                  t,
                  "harness-tsk-add-go",
                  "Add & Run",
                  (_e, cx) => this.addManualTask(cx, true),
                  { primary: true, h: 30, px: 12, textSize: 11.6 }
                )
              )
          )
      )
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .gap(8)
          .flex_wrap()
          .child(
            h_flex()
              .gap(12)
              .flex_wrap()
              .children(
                [
                  { id: "all", label: `All (${all.length})` },
                  { id: "queue", label: `Queue (${countOf("queue")})` },
                  { id: "working", label: `Working (${countOf("working")})` },
                  { id: "blocked", label: `Needs Input (${countOf("blocked")})` },
                  { id: "done", label: `Done (${countOf("done")})` },
                ].map((f) =>
                  this.btn(
                    t,
                    `harness-tsk-f-${f.id}`,
                    f.label,
                    (_e, cx) => {
                      this.taskFilter = f.id;
                      cx.notify();
                    },
                    { accent: this.taskFilter === f.id, h: 26, px: 10, textSize: 11.4 }
                  )
                )
              )
          )
      )
      .child(
        v_flex()
          .id("harness-tsk-list")
          .flex_1()
          .min_h(0)
          .gap(8)
          .overflow_y_scrollbar()
          .when(filtered.length === 0, (el) =>
            el.child(
              v_flex()
                .p(24)
                .gap(6)
                .items_center()
                .rounded(4)
                .bg(t.surface)
                .border_1()
                .border_color(t.border)
                .child(div().text_size(13.5).font_semibold().text_color(t.foreground).child("No tasks yet"))
                .child(
                  div()
                    .text_size(12)
                    .text_color(t.dim)
                    .child("Use the form above to add a local task.")
                )
            )
          )
          .children(
            filtered.map((task) => {
              const st = task.status || "queue";
              const stColor =
                st === "blocked"
                  ? t.blocked
                  : st === "working"
                  ? t.working
                  : st === "done"
                  ? t.done
                  : t.muted;
              return v_flex()
                .id(`harness-tsk-card-${task.id}`)
                .p(13)
                .gap(7)
                .rounded(4)
                .bg(t.surface)
                .border_1()
                .border_color(st === "blocked" ? t.blocked + "66" : t.border)
                .child(
                  h_flex()
                    .items_center()
                    .justify_between()
                    .gap(8)
                    .child(
                      h_flex()
                        .gap(6)
                        .items_center()
                        .flex_wrap()
                        .child(this.pill(t, STATUS_LABEL[st] || st, stColor + "22", stColor))
                        .when(Boolean(task.project), (el) =>
                          el.child(this.pill(t, task.project, t.raised, t.foreground))
                        )
                        .when(Boolean(task.worker), (el) =>
                          el.child(this.pill(t, `→ ${task.worker}`, t.accent + "20", t.accent))
                        )
                    )
                    .child(div().text_size(10.5).text_color(t.dim).child(fmtTime(task.updatedAt || task.createdAt)))
                )
                .child(div().text_size(13.5).font_semibold().text_color(t.foreground).child(task.title))
                .when(Boolean(task.prompt), (el) =>
                  el.child(div().text_size(12).text_color(t.muted).child(task.prompt))
                )
                .child(
                  h_flex()
                    .gap(6)
                    .items_center()
                    .flex_wrap()
                    .pt(2)
                    .child(
                      this.btn(
                        t,
                        `harness-tsk-go-${task.id}`,
                        "Run",
                        (_e, cx) => this.dispatchTask(cx, task),
                        { primary: true, h: 26, px: 10, textSize: 11.2 }
                      )
                    )
                    .child(
                      this.btn(
                        t,
                        `harness-tsk-done-${task.id}`,
                        st === "done" ? "Reopen" : "Done",
                        (_e, cx) => this.updateTaskStatus(cx, task.id, st === "done" ? "queue" : "done"),
                        { accent: st !== "done", h: 26, px: 9, textSize: 11.2 }
                      )
                    )
                    .child(
                      this.btn(
                        t,
                        `harness-tsk-inb-${task.id}`,
                        "+ Inbox",
                        (_e, cx) => this.taskToInbox(cx, task),
                        { h: 26, px: 9, textSize: 11.2 }
                      )
                    )
                    .child(
                      this.btn(
                        t,
                        `harness-tsk-del-${task.id}`,
                        "Delete",
                        (_e, cx) => this.deleteTask(cx, task.id),
                        { h: 26, px: 9, textSize: 11.2 }
                      )
                    )
                );
            })
          )
      );
  }

  renderKanban(t, allWorkers) {
    const cards = this.buildKanbanCards(allWorkers);
    const selected = cards.find((c) => c.id === this.selectedTaskId) || null;

    return v_flex()
      .size_full()
      .gap(10)
      .child(
        h_flex()
          .flex_1()
          .min_h(0)
          .gap(10)
          .children(
            KANBAN_COLS.map((col) => {
              const items = cards.filter((c) => c.status === col.id);
              const colColor =
                col.id === "blocked"
                  ? t.blocked
                  : col.id === "working"
                  ? t.working
                  : col.id === "done"
                  ? t.done
                  : t.muted;
              return v_flex()
                .flex_1()
                .min_w(0)
                .h_full()
                .p(8)
                .gap(8)
                .rounded(4)
                .bg(t.surface)
                .border_1()
                .border_color(t.border)
                .child(
                  h_flex()
                    .items_center()
                    .justify_between()
                    .px(4)
                    .child(
                      h_flex()
                        .gap(6)
                        .items_center()
                        .child(div().size(7).rounded(4).bg(colColor))
                        .child(div().text_size(12).font_semibold().child(col.label))
                    )
                    .child(div().text_size(11).text_color(t.dim).child(String(items.length)))
                )
                .child(
                  v_flex()
                    .id(`harness-kb-col-${col.id}`)
                    .flex_1()
                    .min_h(0)
                    .gap(7)
                    .overflow_y_scrollbar()
                    .children(
                      items.map((card) => {
                        const isSel = selected && selected.id === card.id;
                        return v_flex()
                          .id(`harness-kb-card-${card.id}`)
                          .p(9)
                          .gap(5)
                          .rounded(4)
                          .bg(isSel ? t.selected : t.background)
                          .border_1()
                          .border_color(isSel ? t.accent : t.border)
                          .cursor_pointer()
                          .hover((s) => s.bg(t.hover))
                          .on_click((_e, cx) => {
                            this.selectedTaskId = isSel ? null : card.id;
                            cx.notify();
                          })
                          .child(
                            div()
                              .text_size(12)
                              .font_semibold()
                              .text_color(t.foreground)
                              .child(card.title)
                          )
                          .when(Boolean(card.project || card.worker), (el) =>
                            el.child(
                              h_flex()
                                .gap(4)
                                .flex_wrap()
                                .when(Boolean(card.project), (e2) =>
                                  e2.child(this.pill(t, card.project, t.raised, t.muted))
                                )
                                .when(Boolean(card.worker) && !card.isLiveWorker, (e2) =>
                                  e2.child(this.pill(t, card.worker, t.accent + "1f", t.accent))
                                )
                            )
                          )
                          .when(Boolean(card.prompt), (el) =>
                            el.child(
                              div()
                                .text_size(11)
                                .text_color(t.dim)
                                .truncate()
                                .child(card.prompt)
                            )
                          );
                      })
                    )
                );
            })
          )
      )
      .when(Boolean(selected), (el) =>
        el.child(
          v_flex()
            .p(12)
            .gap(8)
            .rounded(4)
            .bg(t.surface)
            .border_1()
            .border_color(t.accent)
            .child(
              h_flex()
                .items_center()
                .justify_between()
                .gap(8)
                .child(
                  h_flex()
                    .gap(8)
                    .items_center()
                    .child(div().text_size(13).font_semibold().child(selected.title))
                    .child(this.pill(t, STATUS_LABEL[selected.status] || selected.status, t.raised, t.muted))
                )
                .child(
                  h_flex()
                    .gap(6)
                    .when(Boolean(selected.worker), (e2) =>
                      e2.child(
                        this.btn(
                          t,
                          "harness-kb-open-worker",
                          "Worker Detail",
                          () => {
                            const w = allWorkers.find((x) => x.name === selected.worker);
                            if (w && w.live && w.address) {
                              openLiveWorker(w);
                            } else {
                              setShared("harness.selectedWorker", selected.worker);
                              setShared("harness.tab", "workers");
                            }
                          },
                          { h: 24, px: 9, textSize: 11 }
                        )
                      )
                    )
                    .when(!selected.isLiveWorker, (e2) =>
                      e2.child(
                        this.btn(
                          t,
                          "harness-kb-delete-task",
                          "Delete",
                          (_e, cx) => this.deleteTask(cx, selected.id),
                          { h: 24, px: 9, textSize: 11 }
                        )
                      )
                    )
                    .child(
                      this.btn(
                        t,
                        "harness-kb-close-detail",
                        "Close",
                        (_e, cx) => {
                          this.selectedTaskId = null;
                          cx.notify();
                        },
                        { h: 24, px: 9, textSize: 11 }
                      )
                    )
                )
            )
            .when(!selected.isLiveWorker, (e2) =>
              e2.child(
                h_flex()
                  .gap(5)
                  .items_center()
                  .flex_wrap()
                  .child(div().text_size(11).text_color(t.dim).child("Move to:"))
                  .children(
                    KANBAN_COLS.map((c) =>
                      this.btn(
                        t,
                        `harness-kb-mv-${c.id}`,
                        c.label,
                        (_e, cx) => this.updateTaskStatus(cx, selected.id, c.id),
                        { accent: selected.status === c.id, h: 22, px: 8, textSize: 10.6 }
                      )
                    )
                  )
              )
            )
            .when(Boolean(selected.prompt), (e2) =>
              e2.child(div().text_size(11.8).text_color(t.muted).child(selected.prompt))
            )
            .when(selected.notes.length > 0, (e2) =>
              e2.child(
                v_flex()
                  .gap(3)
                  .children(
                    selected.notes.slice(-3).map((n) =>
                      div()
                        .text_size(11.2)
                        .text_color(t.dim)
                        .truncate()
                        .child(`${fmtTime(n.at)} · ${n.from}: ${n.text}`)
                    )
                  )
              )
            )
            .child(
              h_flex()
                .gap(6)
                .child(
                  Input.new(this.kanbanPromptInput)
                    .flex_1()
                    .h(30)
                    .px(9)
                    .rounded(3)
                    .border_1()
                    .border_color(t.input)
                    .bg(t.background)
                    .text_size(12)
                    .text_color(t.foreground)
                )
                .child(
                  this.btn(
                    t,
                    "harness-kb-send-coord",
                    "Send to Sir RWA",
                    (_e, cx) => {
                      const txt = this.kanbanPromptInput.value().trim();
                      if (!txt) return;
                      const msg = `Regarding task "${selected.title}"${selected.worker ? ` (worker: ${selected.worker})` : ""}: ${txt}`;
                      this.sendToCoordinator(cx, msg, "Instructions sent");
                      this.kanbanPromptInput.set_value("");
                    },
                    { primary: true, h: 30 }
                  )
                )
            )
        )
      );
  }

  renderStats(t) {
    const s = this.stats;
    const daily = s?.daily || [];
    const maxTokens = Math.max(1, ...daily.map((d) => Number(d.tokens || 0)));
    const projects = s?.byProject || [];

    const kpi = (label, value, sub, color) =>
      v_flex()
        .flex_1()
        .min_w(0)
        .p(12)
        .gap(4)
        .rounded(4)
        .bg(t.surface)
        .border_1()
        .border_color(t.border)
        .child(div().text_size(11).text_color(t.dim).child(label))
        .child(div().text_size(20).font_semibold().text_color(color || t.foreground).child(value))
        .child(div().text_size(10.8).text_color(t.muted).child(sub));

    return v_flex()
      .id("harness-stats-scroll")
      .size_full()
      .gap(14)
      .overflow_y_scrollbar()
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .child(
            div()
              .text_size(11.5)
              .text_color(t.dim)
              .child(s?.note || "Real token usage from local Codex & Claude Code session logs.")
          )
          .child(
            h_flex()
              .id("harness-st-refresh")
              .size(24)
              .flex_none()
              .items_center()
              .justify_center()
              .text_color(t.dim)
              .cursor_pointer()
              .hover((s) => s.text_color(t.foreground))
              .tooltip("Refresh")
              .on_click((_e, cx) => {
                cx.spawn(async (cx2) => {
                  await this.loadStats();
                  cx2.notify();
                });
              })
              .child(
                svg("mods/harness-worker-bar/refresh.svg")
                  .size(13)
                  .when(this.loadingStats, (el) => el.spin(900))
              )
          )
      )
      .child(
        h_flex()
          .gap(10)
          .child(
            kpi(
              "Tokens Today",
              fmtTokens(s?.today?.tokens),
              `In ${fmtTokens(s?.today?.input)} · Out ${fmtTokens(s?.today?.output)}`,
              t.accent
            )
          )
          .child(
            kpi(
              "Tokens (7d)",
              fmtTokens(s?.last7d?.tokens),
              `${s?.last7d?.sessions ?? 0} sessions`,
              t.foreground
            )
          )
          .child(
            kpi("Active Workers", String(s?.workersActive ?? 0), `${s?.workersTracked ?? 0} tracked`, t.working)
          )
          .child(
            kpi("Tasks Done", `${s?.tasksDone ?? 0} / ${s?.tasksTotal ?? 0}`, "From Tasks board", t.done)
          )
      )
      .child(
        v_flex()
          .p(14)
          .gap(10)
          .rounded(4)
          .bg(t.surface)
          .border_1()
          .border_color(t.border)
          .child(div().text_size(12.5).font_semibold().child("Token Usage (Last 7 Days)"))
          .child(
            h_flex()
              .h(140)
              .gap(10)
              .items_end()
              .pt(8)
              .children(
                daily.map((d) => {
                  const pct = Math.max(0.03, Number(d.tokens || 0) / maxTokens);
                  const barH = Math.round(pct * 96);
                  return v_flex()
                    .flex_1()
                    .min_w(0)
                    .h_full()
                    .justify_end()
                    .items_center()
                    .gap(4)
                    .child(div().text_size(9.8).text_color(t.dim).child(d.tokens > 0 ? fmtTokens(d.tokens) : "0"))
                    .child(
                      div()
                        .w_full()
                        .h(barH)
                        .rounded(2)
                        .bg(d.tokens > 0 ? t.accent : t.raised)
                    )
                    .child(div().text_size(10.5).text_color(t.muted).child(d.label));
                })
              )
          )
      )
      .child(
        v_flex()
          .p(14)
          .gap(8)
          .rounded(4)
          .bg(t.surface)
          .border_1()
          .border_color(t.border)
          .child(div().text_size(12.5).font_semibold().child("Breakdown by Project (14 Days)"))
          .when(projects.length === 0, (el) =>
            el.child(div().text_size(12).text_color(t.dim).child("No session logs recorded yet."))
          )
          .children(
            projects.map((p) =>
              h_flex()
                .py(6)
                .border_t(1)
                .border_color(t.border)
                .items_center()
                .justify_between()
                .gap(8)
                .child(
                  h_flex()
                    .gap(8)
                    .items_center()
                    .min_w(0)
                    .child(div().text_size(12.2).font_medium().truncate().child(p.project))
                    .child(this.pill(t, p.source, t.background, t.dim))
                    .child(div().text_size(11).text_color(t.dim).child(`${p.sessions} sessions`))
                )
                .child(
                  h_flex()
                    .gap(12)
                    .items_center()
                    .child(div().text_size(12).text_color(t.foreground).child(fmtTokens(p.tokens)))
                    .child(
                      div()
                        .text_size(11)
                        .text_color(t.muted)
                        .child(`In ${fmtTokens(p.input)} / Out ${fmtTokens(p.output)}`)
                    )
                )
            )
          )
      );
  }

  renderWorkerDetail(t, w) {
    const hist = [...(w.history || [])].reverse();

    return v_flex()
      .size_full()
      .gap(12)
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .gap(10)
          .child(
            h_flex()
              .gap(8)
              .items_center()
              .child(
                h_flex()
                  .id("harness-wd-back")
                  .size(24)
                  .flex_none()
                  .items_center()
                  .justify_center()
                  .text_color(t.dim)
                  .cursor_pointer()
                  .hover((s) => s.text_color(t.foreground))
                  .tooltip("Back to Workers")
                  .on_click((_e, cx2) => {
                    this.confirmCloseWorker = null;
                    setShared("harness.selectedWorker", null);
                    cx2.notify();
                  })
                  .child(svg("mods/harness-worker-bar/arrow-left.svg").size(14))
              )
              .child(div().text_size(16).font_semibold().child(w.name))
              .child(this.pill(t, "Offline", t.dim + "22", t.dim))
          )
          .child(
            h_flex()
              .gap(6)
              .when(this.confirmCloseWorker !== w.name, (el) =>
                el.child(
                  h_flex()
                    .id("harness-wd-close")
                    .size(24)
                    .flex_none()
                    .items_center()
                    .justify_center()
                    .text_color(t.dim)
                    .cursor_pointer()
                    .hover((s) => s.text_color(t.blocked))
                    .tooltip("Delete Worker")
                    .on_click((_e, cx2) => {
                      this.confirmCloseWorker = w.name;
                      cx2.notify();
                    })
                    .child(svg("mods/harness-worker-bar/close.svg").size(13))
                )
              )
              .when(this.confirmCloseWorker === w.name, (el) =>
                el
                  .child(
                    h_flex()
                      .id("harness-wd-close-confirm")
                      .h(24)
                      .px(4)
                      .flex_none()
                      .items_center()
                      .justify_center()
                      .text_size(11.5)
                      .font_semibold()
                      .text_color(t.blocked)
                      .cursor_pointer()
                      .hover((s) => s.opacity(0.8))
                      .on_click((_e, cx2) => this.closeWorker(cx2, w))
                      .child("Sure?")
                  )
                  .child(
                    this.btn(
                      t,
                      "harness-wd-close-cancel",
                      "Cancel",
                      (_e, cx2) => {
                        this.confirmCloseWorker = null;
                        cx2.notify();
                      },
                      { h: 28, px: 9 }
                    )
                  )
              )
          )
      )
      .child(
        v_flex()
          .flex_1()
          .min_h(0)
          .p(12)
          .gap(8)
          .rounded(4)
          .bg(t.surface)
          .border_1()
          .border_color(t.border)
          .child(div().text_size(11).font_semibold().text_color(t.dim).child("HISTORY"))
          .child(
            v_flex()
              .id("harness-wd-hist-scroll")
              .flex_1()
              .min_h(0)
              .gap(2)
              .overflow_y_scrollbar()
              .when(hist.length === 0, (el) =>
                el.child(div().text_size(12).text_color(t.dim).child("No history entries for this worker yet."))
              )
              .children(
                hist.map((h, idx) =>
                  h_flex()
                    .id(`harness-wd-h-${idx}`)
                    .gap(8)
                    .py(5)
                    .border_t(1)
                    .border_color(t.border)
                    .items_start()
                    .child(div().flex_none().w(76).text_size(10.5).text_color(t.dim).child(fmtTime(h.at)))
                    .child(this.pill(t, h.type || "info", t.background, t.muted))
                    .child(div().flex_1().min_w(0).text_size(11.8).text_color(t.foreground).child(h.text))
                )
              )
          )
      )
      .child(
        h_flex()
          .gap(6)
          .items_center()
          .p(8)
          .rounded(4)
          .bg(t.surface)
          .border_1()
          .border_color(t.border)
          .child(
            Input.new(this.workerCmdInput)
              .flex_1()
              .h(32)
              .px(10)
              .rounded(3)
              .border_1()
              .border_color(t.input)
              .bg(t.background)
              .text_size(12)
              .text_color(t.foreground)
          )
          .child(
            this.btn(
              t,
              "harness-wd-ask-coord",
              "Ask Sir RWA",
              (_e, cx2) => {
                const txt = this.workerCmdInput.value().trim() || "check latest status & progress";
                this.sendToCoordinator(
                  cx2,
                  `Regarding worker "${w.name}" (${w.project || "-"}): ${txt}`,
                  "Sent to Sir RWA"
                );
                this.workerCmdInput.set_value("");
              },
              { primary: true, h: 32, px: 12 }
            )
          )
      );
  }

  renderWorkersTab(t, allWorkers, cx) {
    const selName = shared("harness.selectedWorker") || null;
    if (selName) {
      const target = allWorkers.find((w) => w.name === selName);
      if (target) return this.renderWorkerDetail(t, target, cx);
    }

    return v_flex()
      .id("harness-workers-grid")
      .size_full()
      .gap(10)
      .overflow_y_scrollbar()
      .when(allWorkers.length === 0, (el) =>
        el.child(
          v_flex()
            .p(24)
            .gap(6)
            .items_center()
            .rounded(4)
            .bg(t.surface)
            .border_1()
            .border_color(t.border)
            .child(div().text_size(13.5).font_semibold().child("No workers yet"))
            .child(
              div()
                .text_size(12)
                .text_color(t.dim)
                .child("Start a worker from the sidebar (+ New) or ask Sir RWA in the right panel.")
            )
        )
      )
      .children(
        allWorkers.map((w) => {
          const stColor = w.live ? t[w.status] || t.muted : t.dim;
          return v_flex()
            .id(`harness-wcard-${w.name}`)
            .p(13)
            .gap(7)
            .rounded(4)
            .bg(t.surface)
            .border_1()
            .border_color(w.status === "blocked" && w.live ? t.blocked : t.border)
            .cursor_pointer()
            .hover((s) => s.bg(t.hover))
            .on_click(() => {
              if (w.live && w.address) openLiveWorker(w);
              else setShared("harness.selectedWorker", w.name);
            })
            .child(
              h_flex()
                .items_center()
                .justify_between()
                .gap(8)
                .child(
                  h_flex()
                    .gap(8)
                    .items_center()
                    .child(div().size(8).rounded(4).bg(stColor))
                    .child(div().text_size(13.5).font_semibold().child(w.name))
                    .when(Boolean(w.project), (el) =>
                      el.child(this.pill(t, w.project, t.raised, t.muted))
                    )
                    .child(this.pill(t, w.agent, t.background, t.dim))
                )
                .child(
                  this.pill(
                    t,
                    w.live ? STATUS_LABEL[w.status] || w.status : "Offline",
                    stColor + "22",
                    stColor
                  )
                )
            )
            .when(Boolean(w.currentPrompt), (el) =>
              el.child(div().text_size(11.8).text_color(t.muted).truncate().child(w.currentPrompt))
            )
            .child(
              h_flex()
                .items_center()
                .justify_between()
                .child(
                  div()
                    .text_size(11)
                    .text_color(t.dim)
                    .child(`${w.address || "-"} · ${(w.history || []).length} logs`)
                )
                .child(div().text_size(11).text_color(t.accent).child("View details →"))
            );
        })
      );
  }

  render(cx) {
    const t = theme();
    const rawTab = shared("harness.tab") || "inbox";
    const activeTab = rawTab === "prs" || rawTab === "issues" ? "tasks" : rawTab;
    const allTerms = terminals();
    const liveAgents = agents();
    const allWorkers = this.getAllWorkers(allTerms, liveAgents);
    const liveWorkerCount = allWorkers.filter((w) => w.live).length;
    const openInbox = (this.state.inbox || []).filter((i) => i.status !== "answered").length;
    const openTasks = (this.state.tasks || []).filter((x) => x.status !== "done").length;
    const openKanban = this.buildKanbanCards(allWorkers).filter((c) => c.status !== "done").length;

    const counts = {
      inbox: openInbox,
      tasks: openTasks,
      kanban: openKanban,
      workers: liveWorkerCount,
    };

    let body;
    if (activeTab === "tasks") body = this.renderTasks(t);
    else if (activeTab === "kanban") body = this.renderKanban(t, allWorkers);
    else if (activeTab === "stats") body = this.renderStats(t);
    else if (activeTab === "workers") body = this.renderWorkersTab(t, allWorkers, cx);
    else body = this.renderInbox(t);

    return v_flex()
      .id("harness-board")
      .size_full()
      .min_w(0)
      .bg(t.background)
      .text_color(t.foreground)
      .child(
        h_flex()
          .h(46)
          .px(14)
          .gap(6)
          .items_center()
          .justify_between()
          .bg(t.chrome)
          .border_b(1)
          .border_color(t.border)
          .child(
            h_flex()
              .gap(4)
              .items_center()
              .children(
                TABS.map((tab) => {
                  const on = activeTab === tab.id;
                  const c = counts[tab.id];
                  return h_flex()
                    .id(`harness-tab-${tab.id}`)
                    .h(30)
                    .px(6)
                    .gap(5)
                    .items_center()
                    .text_size(12.2)
                    .when(on, (el) => el.font_semibold())
                    .when(!on, (el) => el.font_medium())
                    .text_color(on ? t.foreground : t.dim)
                    .cursor_pointer()
                    .hover((s) => s.text_color(t.foreground))
                    .on_click(() => {
                      if (tab.id !== "workers") {
                        this.confirmCloseWorker = null;
                        setShared("harness.selectedWorker", null);
                      }
                      setShared("harness.tab", tab.id);
                    })
                    .child(tab.label)
                    .when(typeof c === "number" && c > 0, (el) =>
                      el.child(
                        div()
                          .px(5)
                          .h(16)
                          .flex()
                          .items_center()
                          .rounded(4)
                          .bg(tab.id === "inbox" ? t.accent : t.surface)
                          .text_size(10)
                          .font_semibold()
                          .text_color(tab.id === "inbox" ? t.accent_foreground : t.muted)
                          .child(String(c))
                      )
                    );
                })
              )
          )
          .child(
            h_flex()
              .id("harness-board-refresh")
              .size(24)
              .flex_none()
              .items_center()
              .justify_center()
              .text_color(t.dim)
              .cursor_pointer()
              .hover((s) => s.text_color(t.foreground))
              .tooltip("Refresh")
              .on_click((_e, cx2) => this.refreshAll(cx2))
              .child(
                svg("mods/harness-worker-bar/refresh.svg")
                  .size(13)
                  .when(this.loadingStats, (el) => el.spin(900))
              )
          )
      )
      .child(
        v_flex()
          .flex_1()
          .min_h(0)
          .p(14)
          .child(body)
      );
  }
}
