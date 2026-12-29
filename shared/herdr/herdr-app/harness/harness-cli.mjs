#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";

const HOME = os.homedir();
const HARNESS_DIR = path.join(HOME, ".config", "herdr-app", "harness");
const WORKER_RULES_DIR = path.join(HARNESS_DIR, "worker-rules");
const WORKER_RULE_PATH = path.join(WORKER_RULES_DIR, "AGENTS.md");
const STATE_PATH = path.join(HARNESS_DIR, "state.json");
const CODEX_SESSIONS_DIR = path.join(HOME, ".codex", "sessions");
const CLAUDE_PROJECTS_DIR = path.join(HOME, ".claude", "projects");

const DEFAULT_STATE = {
  config: {
    coordinatorName: "Sir RWA",
    defaultAgent: "agy",
    maxWorkers: 20,
    projectsRoot: path.join(HOME, "Project"),
  },
  inbox: [],
  tasks: [],
  workers: {},
  processes: {},
  history: [],
};

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function readState() {
  ensureDir(HARNESS_DIR);
  if (!fs.existsSync(STATE_PATH)) {
    writeState(structuredClone(DEFAULT_STATE));
  }
  try {
    const raw = fs.readFileSync(STATE_PATH, "utf8");
    const parsed = JSON.parse(raw);
    return {
      config: { ...DEFAULT_STATE.config, ...(parsed.config || {}) },
      inbox: Array.isArray(parsed.inbox) ? parsed.inbox : [],
      tasks: Array.isArray(parsed.tasks) ? parsed.tasks : [],
      workers: parsed.workers && typeof parsed.workers === "object" ? parsed.workers : {},
      processes: parsed.processes && typeof parsed.processes === "object" ? parsed.processes : {},
      history: Array.isArray(parsed.history) ? parsed.history : [],
    };
  } catch {
    return structuredClone(DEFAULT_STATE);
  }
}

function writeState(state) {
  ensureDir(HARNESS_DIR);
  const tmp = `${STATE_PATH}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, STATE_PATH);
}

function makeId(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

function nowIso() {
  return new Date().toISOString();
}

function pushHistory(state, { worker = null, type = "info", text = "" }) {
  const entry = { id: makeId("h"), at: nowIso(), worker, type, text };
  state.history.push(entry);
  if (state.history.length > 500) {
    state.history = state.history.slice(-500);
  }
  return entry;
}

function parseFlags(args) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = args[i + 1];
      if (next === undefined || next.startsWith("--")) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function runCmd(cmd, args, opts = {}) {
  try {
    return execFileSync(cmd, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 8 * 1024 * 1024,
      timeout: opts.timeout || 25000,
    });
  } catch (err) {
    if (opts.allowFail) return null;
    const stderr = err.stderr ? String(err.stderr).trim() : err.message;
    throw new Error(`${cmd} ${args.join(" ")} failed: ${stderr}`);
  }
}

function termNum(addr) {
  const m = /^t([0-9a-f]+)$/i.exec(String(addr || ""));
  return m ? parseInt(m[1], 16) : 0;
}

function getHcTerminals(label = null) {
  const args = ["ls"];
  if (label) args.push("--label", label);
  args.push("--json");
  const out = runCmd("hc", args, { allowFail: true, timeout: 8000 });
  if (!out) return [];
  try {
    const parsed = JSON.parse(out);
    if (Array.isArray(parsed)) return parsed;
    if (Array.isArray(parsed.terminals)) return parsed.terminals;
    return [];
  } catch {
    return [];
  }
}

function isPlainShell(t) {
  const ag = String(t.agent || "").toLowerCase();
  return ag === "zsh" || ag === "bash" || ag === "fish" || ag === "sh";
}

function pickBestCoordinator(list) {
  const live = list.filter((t) => !t.state || t.state === "live");
  if (!live.length) return null;
  live.sort((a, b) => {
    const aShell = isPlainShell(a) ? 1 : 0;
    const bShell = isPlainShell(b) ? 1 : 0;
    if (aShell !== bShell) return aShell - bShell;
    return termNum(b.address) - termNum(a.address);
  });
  return live[0];
}

function findCoordinatorTerminal(state) {
  // 1. Query hc directly by label (hc ls --json omits labels object from output)
  const labeled = getHcTerminals("harness.role=coordinator");
  const bestLabeled = pickBestCoordinator(labeled);
  if (bestLabeled) return bestLabeled;

  // 2. Fallback: live non-shell terminal matching coordinator name or tab `where`
  const coordName = (state.config.coordinatorName || "Sir RWA").toLowerCase();
  const names = new Set([coordName, coordName.replace(/\s+/g, "-"), "sir-rwa", "sir rwa", "coordinator"]);
  const all = getHcTerminals();
  const candidates = all.filter((t) => {
    if (t.state && t.state !== "live") return false;
    if (isPlainShell(t)) return false;
    const n = String(t.name || "").toLowerCase();
    const where = String(t.where || "").toLowerCase();
    return names.has(n) || where.endsWith(` / ${coordName}`);
  });
  return pickBestCoordinator(candidates);
}

function isKnownAgent(name) {
  const a = String(name || "").toLowerCase();
  return a === "codex" || a === "agy" || a === "antigravity" || a === "opencode" || a === "gemini" || a === "claude";
}

function getLiveWorkers(state) {
  const coord = findCoordinatorTerminal(state);
  const coordAddr = coord ? coord.address : null;
  const procAddrs = new Set(getHcTerminals("harness.role=process").map((t) => t.address));
  const labeled = getHcTerminals("harness.role=worker");
  return labeled.filter((t) => {
    if (t.state && t.state !== "live") return false;
    if (coordAddr && t.address === coordAddr) return false;
    if (procAddrs.has(t.address)) return false;
    return true;
  });
}

function getLiveProcesses(state) {
  const coord = findCoordinatorTerminal(state);
  const coordAddr = coord ? coord.address : null;
  const liveWorkers = getLiveWorkers(state);
  const workerAddrs = new Set(liveWorkers.map((w) => w.address));
  const trackedProcs = state.processes || {};
  const labeledProcs = getHcTerminals("harness.role=process");
  const allLive = getHcTerminals().filter((t) => !t.state || t.state === "live");
  const map = new Map();

  for (const t of labeledProcs) {
    if (t.state && t.state !== "live") continue;
    if (coordAddr && t.address === coordAddr) continue;
    if (workerAddrs.has(t.address)) continue;
    const meta = (t.name && trackedProcs[t.name]) || {};
    map.set(t.address, {
      address: t.address,
      name: t.name || meta.name || t.address,
      agent: t.agent || null,
      status: t.status || "idle",
      cwd: t.cwd || meta.cwd || null,
      project: meta.project || (t.cwd ? path.basename(t.cwd) : ""),
      cmd: meta.cmd || "",
      parent: t.parent || meta.parent || null,
    });
  }

  for (const t of allLive) {
    if (map.has(t.address)) continue;
    if (coordAddr && t.address === coordAddr) continue;
    if (workerAddrs.has(t.address)) continue;
    const childOfWorker = t.parent && workerAddrs.has(t.parent);
    const nonAgentChildOfCoord = coordAddr && t.parent === coordAddr && !isKnownAgent(t.agent);
    const trackedByName = t.name && Boolean(trackedProcs[t.name]);
    if (!childOfWorker && !nonAgentChildOfCoord && !trackedByName) continue;
    const meta = (t.name && trackedProcs[t.name]) || {};
    map.set(t.address, {
      address: t.address,
      name: t.name || meta.name || t.address,
      agent: t.agent || null,
      status: t.status || "idle",
      cwd: t.cwd || meta.cwd || null,
      project: meta.project || (t.cwd ? path.basename(t.cwd) : ""),
      cmd: meta.cmd || "",
      parent: t.parent || meta.parent || null,
    });
  }

  return Array.from(map.values()).sort((a, b) => termNum(b.address) - termNum(a.address));
}

function readWorkerRule() {
  try {
    return fs.readFileSync(WORKER_RULE_PATH, "utf8").trim();
  } catch {
    return "";
  }
}

function agentCommand(agent, task) {
  const a = String(agent || "agy").toLowerCase();
  const rule = readWorkerRule();
  if (a === "codex") {
    const args = ["codex", "--no-daemon", "--sandbox", "danger-full-access"];
    if (rule) {
      args.push("-c", `developer_instructions=${JSON.stringify(rule)}`);
    }
    if (task) args.push(task);
    return args;
  }
  if (a === "opencode") {
    const combined = rule ? (task ? `${rule}\n\nTask:\n${task}` : rule) : task;
    return combined ? ["opencode", combined] : ["opencode"];
  }
  if (a === "gemini") {
    const combined = rule ? (task ? `${rule}\n\nTask:\n${task}` : rule) : task;
    return combined ? ["gemini", combined] : ["gemini"];
  }
  const args = ["agy"];
  if (fs.existsSync(WORKER_RULES_DIR)) {
    args.push("--add-dir", WORKER_RULES_DIR);
  }
  if (task) {
    args.push("-i", task);
  }
  return args;
}

function outJson(obj) {
  process.stdout.write(JSON.stringify(obj, null, 2) + "\n");
}

function fail(msg) {
  process.stderr.write(JSON.stringify({ ok: false, error: msg }) + "\n");
  process.exit(1);
}

function parseOptionsStr(str) {
  if (!str || typeof str !== "string") return [];
  return str
    .split("|")
    .map((s) => s.trim())
    .filter(Boolean);
}

function sanitizeName(name) {
  return String(name || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
}

function listProjectDirs(projectsRoot) {
  try {
    if (!fs.existsSync(projectsRoot)) return [];
    return fs
      .readdirSync(projectsRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith("."))
      .map((d) => ({ name: d.name, path: path.join(projectsRoot, d.name) }))
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

function handleInit() {
  const state = readState();
  writeState(state);
  outJson({ ok: true, statePath: STATE_PATH, config: state.config });
}

function handleStatus() {
  const state = readState();
  const coord = findCoordinatorTerminal(state);
  const liveWorkers = getLiveWorkers(state);
  const liveProcesses = getLiveProcesses(state);
  const openInbox = state.inbox.filter((i) => i.status !== "answered");
  const counts = { queue: 0, working: 0, blocked: 0, done: 0 };
  for (const t of state.tasks) {
    if (counts[t.status] !== undefined) counts[t.status]++;
  }
  outJson({
    ok: true,
    config: state.config,
    coordinator: coord
      ? {
          address: coord.address,
          name: coord.name || state.config.coordinatorName,
          agent: coord.agent || null,
          status: coord.status || "idle",
          cwd: coord.cwd || null,
        }
      : null,
    activeWorkers: liveWorkers.length,
    maxWorkers: state.config.maxWorkers,
    workers: liveWorkers.map((w) => ({
      address: w.address,
      name: w.name || w.address,
      agent: w.agent || null,
      status: w.status || "idle",
      cwd: w.cwd || null,
    })),
    activeProcesses: liveProcesses.length,
    processes: liveProcesses,
    openInboxCount: openInbox.length,
    kanbanCounts: counts,
    projects: listProjectDirs(state.config.projectsRoot),
  });
}

function handleConfig(rest) {
  const sub = rest[0];
  const { flags } = parseFlags(rest.slice(1));
  const state = readState();
  if (sub === "set") {
    if (flags["coordinator-name"]) state.config.coordinatorName = String(flags["coordinator-name"]);
    if (flags.agent) state.config.defaultAgent = String(flags.agent);
    if (flags["max-workers"]) {
      const n = Number(flags["max-workers"]);
      if (Number.isFinite(n) && n >= 1 && n <= 100) state.config.maxWorkers = Math.floor(n);
    }
    if (flags["projects-root"]) state.config.projectsRoot = String(flags["projects-root"]);
    writeState(state);
  }
  outJson({ ok: true, config: state.config });
}

function handleInbox(rest) {
  const sub = rest[0];
  const { positional, flags } = parseFlags(rest.slice(1));
  const state = readState();

  if (sub === "list") {
    const items = flags.all ? state.inbox : state.inbox.filter((i) => i.status !== "answered");
    outJson(items);
    return;
  }

  if (sub === "add") {
    const title = flags.title ? String(flags.title).trim() : positional.join(" ").trim();
    if (!title) fail("Missing --title");
    const ts = nowIso();
    const item = {
      id: makeId("inb"),
      title,
      project: flags.project ? String(flags.project) : "",
      source: flags.source ? String(flags.source) : "manual",
      context: flags.context ? String(flags.context) : "",
      targetWorker: flags.worker ? String(flags.worker) : "",
      options: parseOptionsStr(flags.options),
      status: flags.status ? String(flags.status) : "waiting_enrichment",
      selectedOption: null,
      createdAt: ts,
      updatedAt: ts,
    };
    state.inbox.unshift(item);
    pushHistory(state, { worker: item.targetWorker || null, type: "inbox", text: `New inbox: ${item.title}` });
    writeState(state);
    outJson({ ok: true, item });
    return;
  }

  if (sub === "update") {
    const id = positional[0];
    if (!id) fail("Missing inbox id");
    const item = state.inbox.find((i) => i.id === id);
    if (!item) fail(`Inbox item not found: ${id}`);
    if (flags.title !== undefined) item.title = String(flags.title);
    if (flags.project !== undefined) item.project = String(flags.project);
    if (flags.context !== undefined) item.context = String(flags.context);
    if (flags.worker !== undefined) item.targetWorker = String(flags.worker);
    if (flags.options !== undefined) item.options = parseOptionsStr(flags.options);
    if (flags.status !== undefined) item.status = String(flags.status);
    if (flags.selected !== undefined) item.selectedOption = String(flags.selected);
    item.updatedAt = nowIso();
    pushHistory(state, {
      worker: item.targetWorker || null,
      type: "inbox",
      text: `Inbox updated (${item.id}): ${item.title} [${item.status}]`,
    });
    writeState(state);
    outJson({ ok: true, item });
    return;
  }

  if (sub === "answer") {
    const id = positional[0];
    const choice = flags.choice !== undefined ? String(flags.choice) : "";
    if (!id || !choice) fail('Usage: inbox answer <id> --choice "..."');
    const item = state.inbox.find((i) => i.id === id);
    if (!item) fail(`Inbox item not found: ${id}`);
    item.status = "answered";
    item.selectedOption = choice;
    item.updatedAt = nowIso();
    pushHistory(state, {
      worker: item.targetWorker || null,
      type: "reply",
      text: `Inbox answer (${item.title}): ${choice}`,
    });
    writeState(state);

    const msg = [
      `[INBOX ANSWER #${item.id}]`,
      `Title: ${item.title}`,
      item.project ? `Project: ${item.project}` : null,
      item.targetWorker ? `Target Worker: ${item.targetWorker}` : null,
      item.context ? `Context: ${item.context}` : null,
      `User Choice: ${choice}`,
      `Please follow up / delegate to the appropriate worker and update the board via herdr-harness task/worker log.`,
    ]
      .filter(Boolean)
      .join("\n");

    const sent = sendToCoordinatorInternal(state, msg);
    outJson({ ok: true, item, coordinator: sent });
    return;
  }

  if (sub === "delete" || sub === "rm") {
    const id = positional[0];
    if (!id) fail("Missing inbox id");
    const before = state.inbox.length;
    state.inbox = state.inbox.filter((i) => i.id !== id);
    writeState(state);
    outJson({ ok: true, removed: before - state.inbox.length });
    return;
  }

  fail("Usage: inbox <list|add|update|answer|delete>");
}

function handleTask(rest) {
  const sub = rest[0];
  const { positional, flags } = parseFlags(rest.slice(1));
  const state = readState();

  if (sub === "list") {
    outJson(state.tasks);
    return;
  }

  if (sub === "add") {
    const title = flags.title ? String(flags.title).trim() : positional.join(" ").trim();
    if (!title) fail("Missing --title");
    const ts = nowIso();
    const task = {
      id: makeId("tsk"),
      title,
      project: flags.project ? String(flags.project) : "",
      worker: flags.worker ? String(flags.worker) : "",
      status: flags.status ? String(flags.status) : "queue",
      prompt: flags.prompt ? String(flags.prompt) : "",
      createdAt: ts,
      updatedAt: ts,
      notes: flags.note ? [{ at: ts, from: flags.from ? String(flags.from) : "coordinator", text: String(flags.note) }] : [],
    };
    state.tasks.unshift(task);
    pushHistory(state, { worker: task.worker || null, type: "status", text: `New task [${task.status}]: ${task.title}` });
    writeState(state);
    outJson({ ok: true, task });
    return;
  }

  if (sub === "update") {
    const id = positional[0];
    if (!id) fail("Missing task id");
    const task = state.tasks.find((t) => t.id === id);
    if (!task) fail(`Task not found: ${id}`);
    const ts = nowIso();
    if (flags.title !== undefined) task.title = String(flags.title);
    if (flags.project !== undefined) task.project = String(flags.project);
    if (flags.worker !== undefined) task.worker = String(flags.worker);
    if (flags.status !== undefined) task.status = String(flags.status);
    if (flags.prompt !== undefined) task.prompt = String(flags.prompt);
    if (flags.note !== undefined) {
      const from = flags.from ? String(flags.from) : "coordinator";
      task.notes.push({ at: ts, from, text: String(flags.note) });
      pushHistory(state, { worker: task.worker || null, type: "reply", text: `[${task.title}] ${from}: ${flags.note}` });
    } else if (flags.status !== undefined) {
      pushHistory(state, { worker: task.worker || null, type: "status", text: `Task "${task.title}" -> ${task.status}` });
    }
    task.updatedAt = ts;
    writeState(state);
    outJson({ ok: true, task });
    return;
  }

  if (sub === "delete" || sub === "rm") {
    const id = positional[0];
    if (!id) fail("Missing task id");
    const before = state.tasks.length;
    state.tasks = state.tasks.filter((t) => t.id !== id);
    writeState(state);
    outJson({ ok: true, removed: before - state.tasks.length });
    return;
  }

  fail("Usage: task <list|add|update|delete>");
}

function handleWorker(rest) {
  const sub = rest[0];
  const { positional, flags } = parseFlags(rest.slice(1));
  const state = readState();

  if (sub === "list") {
    outJson(state.workers);
    return;
  }

  if (sub === "register") {
    const name = sanitizeName(flags.name || positional[0]);
    if (!name) fail("Missing --name");
    const ts = nowIso();
    const existing = state.workers[name] || {
      name,
      address: "",
      project: "",
      cwd: "",
      agent: state.config.defaultAgent,
      status: "idle",
      currentPrompt: "",
      createdAt: ts,
      updatedAt: ts,
      history: [],
    };
    if (flags.address) existing.address = String(flags.address);
    if (flags.project) existing.project = String(flags.project);
    if (flags.cwd) existing.cwd = String(flags.cwd);
    if (flags.agent) existing.agent = String(flags.agent);
    if (flags.status) existing.status = String(flags.status);
    if (flags.prompt) {
      existing.currentPrompt = String(flags.prompt);
      existing.history.push({ at: ts, type: "prompt", text: String(flags.prompt) });
    }
    existing.updatedAt = ts;
    state.workers[name] = existing;
    pushHistory(state, { worker: name, type: "status", text: `Worker registered: ${name}${existing.project ? ` (${existing.project})` : ""}` });
    writeState(state);
    outJson({ ok: true, worker: existing });
    return;
  }

  if (sub === "log") {
    const name = sanitizeName(flags.name || positional[0]);
    if (!name) fail("Missing --name");
    const ts = nowIso();
    const existing = state.workers[name] || {
      name,
      address: "",
      project: "",
      cwd: "",
      agent: state.config.defaultAgent,
      status: "idle",
      currentPrompt: "",
      createdAt: ts,
      updatedAt: ts,
      history: [],
    };
    if (flags.status !== undefined) existing.status = String(flags.status);
    if (flags.address !== undefined) existing.address = String(flags.address);
    if (flags.text) {
      const type = flags.type ? String(flags.type) : "reply";
      existing.history.push({ at: ts, type, text: String(flags.text) });
      if (type === "prompt") existing.currentPrompt = String(flags.text);
      if (existing.history.length > 200) existing.history = existing.history.slice(-200);
      pushHistory(state, { worker: name, type, text: `[${name}] ${flags.text}` });
    }
    existing.updatedAt = ts;
    state.workers[name] = existing;
    writeState(state);
    outJson({ ok: true, worker: existing });
    return;
  }

  if (sub === "spawn") {
    const rawName = flags.name || positional[0];
    const name = sanitizeName(rawName);
    if (!name) fail("Missing --name");
    const cwd = flags.cwd ? String(flags.cwd) : state.config.projectsRoot;
    const project = flags.project ? String(flags.project) : path.basename(cwd);
    const agent = flags.agent ? String(flags.agent) : state.config.defaultAgent;
    const task = flags.task ? String(flags.task) : "";

    const liveWorkers = getLiveWorkers(state);
    if (liveWorkers.length >= state.config.maxWorkers) {
      fail(`Max worker limit reached (${liveWorkers.length}/${state.config.maxWorkers}).`);
    }

    const cmd = agentCommand(agent, task);
    const hcArgs = [
      "run",
      "--bg",
      "--json",
      "--name",
      name,
      "--cwd",
      cwd,
      "--label",
      "harness.role=worker",
      "--label",
      `harness.project=${project}`,
      "--",
      ...cmd,
    ];
    const out = runCmd("hc", hcArgs, { timeout: 30000 });
    let result = {};
    try {
      result = JSON.parse(out);
    } catch {
      result = { raw: out.trim() };
    }
    const address = result.address || (result.terminal && result.terminal.address) || name;
    const ts = nowIso();
    const existing = state.workers[name] || {
      name,
      address,
      project,
      cwd,
      agent,
      status: "working",
      currentPrompt: task,
      createdAt: ts,
      updatedAt: ts,
      history: [],
    };
    existing.address = address;
    existing.project = project;
    existing.cwd = cwd;
    existing.agent = agent;
    existing.status = task ? "working" : "idle";
    if (task) existing.currentPrompt = task;
    existing.history.push({
      at: ts,
      type: "prompt",
      text: task ? `Worker started (${agent}): ${task}` : `Worker started (${agent}) in ${cwd}`,
    });
    existing.updatedAt = ts;
    state.workers[name] = existing;
    pushHistory(state, { worker: name, type: "status", text: `Spawned worker ${name} (${agent}) in ${project}` });
    writeState(state);
    outJson({ ok: true, worker: existing, hc: result });
    return;
  }

  if (sub === "close" || sub === "kill" || sub === "rm") {
    const rawName = flags.name || positional[0] || "";
    const name = sanitizeName(rawName);
    const addr = flags.address ? String(flags.address) : "";
    if (!name && !addr) fail("Usage: worker close --name <name> [--address <addr>]");
    const target = addr || (state.workers[name] && state.workers[name].address) || name;
    if (target) {
      runCmd("hc", ["kill", target], { allowFail: true, timeout: 10000 });
    }
    let removed = 0;
    if (name && state.workers[name]) {
      delete state.workers[name];
      removed++;
    }
    if (addr) {
      for (const [k, v] of Object.entries(state.workers)) {
        if (v && v.address === addr) {
          delete state.workers[k];
          removed++;
        }
      }
    }
    pushHistory(state, { worker: name || addr, type: "status", text: `Worker closed: ${name || addr}` });
    writeState(state);
    outJson({ ok: true, name, address: addr || null, removed });
    return;
  }

  fail("Usage: worker <list|register|log|spawn|close>");
}

function handleProcess(rest) {
  const sub = rest[0];
  const { positional, flags } = parseFlags(rest.slice(1));
  const state = readState();

  if (sub === "list") {
    outJson(getLiveProcesses(state));
    return;
  }

  if (sub === "start") {
    const cmd = flags.cmd ? String(flags.cmd).trim() : positional.join(" ").trim();
    const cwd = flags.cwd ? String(flags.cwd) : state.config.projectsRoot;
    const project = flags.project ? String(flags.project) : path.basename(cwd);
    const parent = flags.parent ? String(flags.parent) : "";

    const liveNames = new Set(
      getHcTerminals()
        .filter((t) => (!t.state || t.state === "live") && t.name)
        .map((t) => t.name)
    );

    let name = "";
    if (flags.name) {
      name = sanitizeName(String(flags.name)) || "proc";
      if (liveNames.has(name)) {
        const suffix = Math.random().toString(36).slice(2, 6);
        name = `${name.slice(0, 27)}-${suffix}`;
      }
    } else if (cmd) {
      name = sanitizeName(cmd.replace(/[^a-zA-Z0-9_-]+/g, "-")) || "proc";
      if (liveNames.has(name)) {
        const suffix = Math.random().toString(36).slice(2, 6);
        name = `${name.slice(0, 27)}-${suffix}`;
      }
    } else {
      let n = 1;
      while (liveNames.has(`proc-${n}`)) n++;
      name = `proc-${n}`;
    }

    const hcArgs = [
      "run",
      "--bg",
      "--no-notify",
      "--json",
      "--name",
      name,
      "--cwd",
      cwd,
      "--label",
      "harness.role=process",
      "--label",
      `harness.project=${project}`,
    ];
    if (cmd) {
      hcArgs.push("--label", `harness.cmd=${cmd.slice(0, 120)}`);
    }
    if (parent) {
      hcArgs.push("--parent", parent);
    }
    hcArgs.push("--", "zsh");

    const out = runCmd("hc", hcArgs, { timeout: 30000 });
    let result = {};
    try {
      result = JSON.parse(out);
    } catch {
      result = { raw: out.trim() };
    }
    const address = result.address || (result.terminal && result.terminal.address) || name;

    if (cmd) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
      runCmd("hc", ["send", address, cmd], { allowFail: true, timeout: 10000 });
    }

    const ts = nowIso();
    const proc = {
      name,
      address,
      cmd,
      cwd,
      project,
      parent: parent || null,
      createdAt: ts,
    };
    state.processes[name] = proc;
    pushHistory(state, {
      worker: name,
      type: "status",
      text: cmd ? `Process started: ${name} (${cmd})` : `Process started: ${name}`,
    });
    writeState(state);
    outJson({ ok: true, process: proc, hc: result });
    return;
  }

  if (sub === "stop" || sub === "kill" || sub === "rm") {
    const rawName = flags.name || positional[0] || "";
    const name = sanitizeName(rawName);
    const addr = flags.address ? String(flags.address) : "";
    if (!name && !addr) fail("Usage: process stop [--name <name>] [--address <addr>]");
    const target = addr || (state.processes[name] && state.processes[name].address) || name;
    if (target) {
      runCmd("hc", ["kill", target], { allowFail: true, timeout: 10000 });
    }
    let removed = 0;
    if (name && state.processes[name]) {
      delete state.processes[name];
      removed++;
    }
    if (addr) {
      for (const [k, v] of Object.entries(state.processes)) {
        if (v && v.address === addr) {
          delete state.processes[k];
          removed++;
        }
      }
    }
    pushHistory(state, { worker: name || addr, type: "status", text: `Process stopped: ${name || addr}` });
    writeState(state);
    outJson({ ok: true, name, address: addr || null, removed });
    return;
  }

  fail("Usage: process <list|start|stop>");
}

function sendToCoordinatorInternal(state, message) {
  const coord = findCoordinatorTerminal(state);
  if (!coord) {
    return { ok: false, error: "Coordinator is not running. Start Sir RWA from the sidebar first." };
  }
  const res = runCmd("hc", ["send", coord.address, message], { allowFail: true, timeout: 15000 });
  if (res === null) {
    return { ok: false, terminal: coord.address, error: `Failed to send message to Sir RWA (${coord.address}).` };
  }
  pushHistory(state, { worker: coord.name || state.config.coordinatorName, type: "prompt", text: message.slice(0, 240) });
  writeState(state);
  return { ok: true, terminal: coord.address, name: coord.name || state.config.coordinatorName };
}

function handleSendCoordinator(rest) {
  const { positional, flags } = parseFlags(rest);
  const message = flags.message ? String(flags.message) : positional.join(" ");
  if (!message.trim()) fail("Missing --message");
  const state = readState();
  const res = sendToCoordinatorInternal(state, message.trim());
  outJson(res);
}

function collectFiles(dir, cutoffMs, out = [], depth = 0) {
  if (depth > 5 || !fs.existsSync(dir)) return out;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      collectFiles(full, cutoffMs, out, depth + 1);
    } else if (e.isFile() && e.name.endsWith(".jsonl")) {
      try {
        const st = fs.statSync(full);
        if (st.mtimeMs >= cutoffMs) {
          out.push({ path: full, name: e.name, mtimeMs: st.mtimeMs });
        }
      } catch {
        // skip
      }
    }
  }
  return out;
}

function dateKey(ms) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function sessionDateFromFile(fileName, fallbackMs) {
  const m = /rollout-(\d{4}-\d{2}-\d{2})/.exec(fileName || "");
  if (m) return m[1];
  return dateKey(fallbackMs);
}

function handleStats() {
  const state = readState();
  const now = Date.now();
  const cutoff14d = now - 14 * 86400000;
  const todayKey = dateKey(now);

  // Build last 7 days map
  const dailyMap = new Map();
  for (let i = 6; i >= 0; i--) {
    const k = dateKey(now - i * 86400000);
    dailyMap.set(k, { date: k, label: k.slice(5), tokens: 0, input: 0, cached: 0, output: 0, sessions: 0 });
  }
  const byProject = new Map();

  function addUsage(project, source, day, inputTokens, cachedTokens, outputTokens) {
    const total = inputTokens + outputTokens;
    if (total <= 0) return;
    if (dailyMap.has(day)) {
      const d = dailyMap.get(day);
      d.tokens += total;
      d.input += inputTokens;
      d.cached += cachedTokens;
      d.output += outputTokens;
      d.sessions += 1;
    }
    const projKey = project || "(other)";
    const cur = byProject.get(projKey) || { project: projKey, source, tokens: 0, input: 0, cached: 0, output: 0, sessions: 0 };
    cur.tokens += total;
    cur.input += inputTokens;
    cur.cached += cachedTokens;
    cur.output += outputTokens;
    cur.sessions += 1;
    byProject.set(projKey, cur);
  }

  // Scan Codex sessions (last token_count event per file, real rollout date from filename)
  const codexFiles = collectFiles(CODEX_SESSIONS_DIR, cutoff14d);
  for (const f of codexFiles) {
    const day = sessionDateFromFile(f.name, f.mtimeMs);
    let text;
    try {
      text = fs.readFileSync(f.path, "utf8");
    } catch {
      continue;
    }
    let cwd = "";
    let lastUsage = null;
    for (const line of text.split("\n")) {
      if (!line) continue;
      if (!cwd && line.includes('"turn_context"')) {
        try {
          const obj = JSON.parse(line);
          if (obj.type === "turn_context" && obj.payload && obj.payload.cwd) {
            cwd = obj.payload.cwd;
          }
        } catch {
          // ignore
        }
      }
      if (line.includes('"token_count"')) {
        try {
          const obj = JSON.parse(line);
          if (
            obj.type === "event_msg" &&
            obj.payload &&
            obj.payload.type === "token_count" &&
            obj.payload.info &&
            obj.payload.info.total_token_usage
          ) {
            lastUsage = obj.payload.info.total_token_usage;
          }
        } catch {
          // ignore
        }
      }
    }
    if (lastUsage) {
      const inp = Number(lastUsage.input_tokens || 0);
      const cached = Number(lastUsage.cached_input_tokens || 0);
      const out = Number(lastUsage.output_tokens || 0);
      const proj = cwd ? path.basename(cwd) : "codex";
      addUsage(proj, "codex", day, inp, cached, out);
    }
  }

  // Scan Claude Code sessions (assistant message.usage if present)
  const claudeFiles = collectFiles(CLAUDE_PROJECTS_DIR, cutoff14d);
  for (const f of claudeFiles) {
    let text;
    try {
      text = fs.readFileSync(f.path, "utf8");
    } catch {
      continue;
    }
    let inp = 0;
    let cached = 0;
    let out = 0;
    let cwd = "";
    for (const line of text.split("\n")) {
      if (!line || (!line.includes('"usage"') && !line.includes('"cwd"'))) continue;
      try {
        const obj = JSON.parse(line);
        if (!cwd && obj.cwd) cwd = obj.cwd;
        const usage = obj.message && obj.message.usage;
        if (usage) {
          inp +=
            Number(usage.input_tokens || 0) +
            Number(usage.cache_read_input_tokens || 0) +
            Number(usage.cache_creation_input_tokens || 0);
          cached += Number(usage.cache_read_input_tokens || 0);
          out += Number(usage.output_tokens || 0);
        }
      } catch {
        // ignore
      }
    }
    if (inp + out > 0) {
      const proj = cwd ? path.basename(cwd) : path.basename(path.dirname(f.path));
      addUsage(proj, "claude", dateKey(f.mtimeMs), inp, cached, out);
    }
  }

  const daily = Array.from(dailyMap.values());
  const todayRow = dailyMap.get(todayKey) || { tokens: 0, input: 0, cached: 0, output: 0, sessions: 0 };
  const total7dTokens = daily.reduce((s, d) => s + d.tokens, 0);
  const total7dSessions = daily.reduce((s, d) => s + d.sessions, 0);

  const projects = Array.from(byProject.values())
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, 12);

  const doneTasks = state.tasks.filter((t) => t.status === "done").length;
  const liveWorkers = getLiveWorkers(state).length;

  outJson({
    ok: true,
    note: "Real token usage from local Codex (~/.codex/sessions) & Claude Code (~/.claude/projects) session logs.",
    today: {
      tokens: todayRow.tokens,
      input: todayRow.input,
      cached: todayRow.cached,
      output: todayRow.output,
      sessions: todayRow.sessions,
    },
    last7d: {
      tokens: total7dTokens,
      sessions: total7dSessions,
    },
    workersActive: liveWorkers,
    workersTracked: Object.keys(state.workers).length,
    tasksTotal: state.tasks.length,
    tasksDone: doneTasks,
    daily,
    byProject: projects,
  });
}

function handleProjects() {
  const state = readState();
  outJson(listProjectDirs(state.config.projectsRoot));
}

function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  try {
    switch (cmd) {
      case "init":
        handleInit();
        break;
      case "status":
        handleStatus();
        break;
      case "config":
        handleConfig(rest);
        break;
      case "inbox":
        handleInbox(rest);
        break;
      case "task":
        handleTask(rest);
        break;
      case "worker":
        handleWorker(rest);
        break;
      case "spawn":
        handleWorker(["spawn", ...rest]);
        break;
      case "process":
        handleProcess(rest);
        break;
      case "send-coordinator":
        handleSendCoordinator(rest);
        break;
      case "stats":
        handleStats();
        break;
      case "projects":
        handleProjects();
        break;
      default:
        outJson({
          ok: true,
          usage: [
            "herdr-harness init",
            "herdr-harness status",
            "herdr-harness projects",
            'herdr-harness config set [--coordinator-name "Sir RWA"] [--agent agy|codex|opencode|gemini] [--max-workers 20]',
            "herdr-harness inbox <list|add|update|answer|delete>",
            "herdr-harness task <list|add|update|delete>",
            "herdr-harness worker <list|register|log|spawn|close>",
            'herdr-harness process <list|start|stop>',
            'herdr-harness spawn --name <w> --cwd <dir> [--project <p>] [--agent <a>] [--task "..."]',
            'herdr-harness send-coordinator --message "..."',
            "herdr-harness stats",
          ],
        });
    }
  } catch (err) {
    fail(err && err.message ? err.message : String(err));
  }
}

main();
