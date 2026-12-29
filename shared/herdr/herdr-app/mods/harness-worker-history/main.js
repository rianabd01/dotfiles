// Compact, minimizable HISTORY panel + quick "Ask Sir RWA" input beneath the live worker terminal.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import {
  exec,
  run,
  theme,
  shared,
  setShared,
  layout,
  terminals,
  home,
  checking,
  watchFolder,
  readTextFile,
  notify,
} from "herdr";

function findNode(node, id) {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return node;
  for (const ch of node.children ?? []) {
    const f = findNode(ch, id);
    if (f) return f;
  }
  return null;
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

export default class HarnessWorkerHistory extends View {
  init(_props, cx) {
    this.workers = {};
    this.watch = null;
    this.expandedHeight = 200;
    this.askInput = InputState.new();
    this.askInput.on("submit", (_e, cx2) => this.askCoordinator(cx2));

    if (checking()) return;

    this.loadStateAsync(cx);
    this.startWatch(cx);
  }

  toggleMinimize(cx) {
    const curMin = Boolean(shared("harness.historyMinimized"));
    if (!curMin) {
      const curPx = findNode(layout(), "worker-history")?.size?.px;
      this.expandedHeight = typeof curPx === "number" && curPx >= 140 ? curPx : 200;
      setShared("harness.historyMinimized", true);
      run("layout.resize", { id: "worker-history", px: 76 });
    } else {
      setShared("harness.historyMinimized", false);
      run("layout.resize", { id: "worker-history", px: this.expandedHeight || 200 });
    }
    cx.notify();
  }

  startWatch(cx) {
    const dir = home() + "/.config/herdr-app/harness";
    cx.spawn(async (cx2) => {
      for (;;) {
        try {
          this.watch = watchFolder(dir);
          const changed = await this.watch;
          if (!changed || !changed.length) break;
          await this.loadState();
          cx2.notify();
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
        this.workers = parsed.workers && typeof parsed.workers === "object" ? parsed.workers : {};
      }
    } catch {
      // keep existing
    }
  }

  loadStateAsync(cx) {
    cx.spawn(async (cx2) => {
      await this.loadState();
      cx2.notify();
    });
  }

  askCoordinator(cx) {
    const txt = this.askInput.value().trim();
    if (!txt) return;
    const treeTerm = findNode(layout(), "worker-live-term")?.content?.terminal || null;
    const addr = shared("harness.activeWorkerAddr") || treeTerm || "";
    const term = addr ? terminals().find((x) => x.address === addr) : null;
    const wName = shared("harness.selectedWorker") || term?.name || addr || "worker";
    const msg = `Regarding worker "${wName}"${addr ? ` (${addr})` : ""}: ${txt}`;
    this.askInput.set_value("");
    cx.spawn(async (cx2) => {
      try {
        const res = await exec("herdr-harness", ["send-coordinator", "--message", msg], {
          timeout: 20000,
        });
        const parsed = res.stdout ? JSON.parse(res.stdout) : {};
        if (parsed.ok) {
          notify({
            title: "Sent to Sir RWA",
            body: `${parsed.name || "Sir RWA"} (${parsed.terminal || ""})`,
            level: "success",
          });
          await this.loadState();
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

  render() {
    const t = theme();
    const minimized = Boolean(shared("harness.historyMinimized"));
    const treeTerm = findNode(layout(), "worker-live-term")?.content?.terminal || null;
    const addr = shared("harness.activeWorkerAddr") || treeTerm || null;
    const term = addr ? terminals().find((x) => x.address === addr) : null;
    const wName =
      shared("harness.selectedWorker") ||
      term?.name ||
      (addr ? Object.keys(this.workers).find((k) => this.workers[k]?.address === addr) : null) ||
      null;
    const meta = (wName && this.workers[wName]) || null;
    const hist = meta && Array.isArray(meta.history) ? [...meta.history].reverse() : [];

    return v_flex()
      .id("harness-worker-history")
      .size_full()
      .min_h(0)
      .px(10)
      .py(8)
      .gap(6)
      .bg(t.surface)
      .text_color(t.foreground)
      .child(
        h_flex()
          .flex_none()
          .h(22)
          .items_center()
          .justify_between()
          .child(
            div()
              .text_size(11)
              .font_semibold()
              .text_color(t.dim)
              .child(minimized && hist.length > 0 ? `HISTORY (${hist.length})` : "HISTORY")
          )
          .child(
            h_flex()
              .id("harness-wh-toggle")
              .w(22)
              .h(20)
              .flex_none()
              .items_center()
              .justify_center()
              .text_color(t.dim)
              .cursor_pointer()
              .hover((s) => s.text_color(t.foreground))
              .tooltip(minimized ? "Show history" : "Minimize history")
              .on_click((_e, cx) => this.toggleMinimize(cx))
              .child(
                svg(
                  minimized
                    ? "mods/harness-worker-history/chevron-up.svg"
                    : "mods/harness-worker-history/chevron-down.svg"
                ).size(12)
              )
          )
      )
      .when(!minimized, (el) =>
        el.child(
          v_flex()
            .id("harness-wh-scroll")
            .flex_1()
            .min_h(0)
            .gap(2)
            .overflow_y_scrollbar()
            .when(hist.length === 0, (e2) =>
              e2.child(
                div()
                  .text_size(11.5)
                  .text_color(t.dim)
                  .child("No history entries for this worker yet.")
              )
            )
            .children(
              hist.map((h, idx) =>
                h_flex()
                  .id(`harness-wh-h-${idx}`)
                  .gap(8)
                  .py(4)
                  .border_t(1)
                  .border_color(t.border)
                  .items_start()
                  .child(div().flex_none().w(76).text_size(10.5).text_color(t.dim).child(fmtTime(h.at)))
                  .child(
                    div()
                      .flex_none()
                      .px(6)
                      .h(18)
                      .flex()
                      .items_center()
                      .rounded(3)
                      .bg(t.background)
                      .text_size(10.2)
                      .text_color(t.muted)
                      .child(h.type || "info")
                  )
                  .child(
                    div()
                      .flex_1()
                      .min_w(0)
                      .text_size(11.5)
                      .text_color(t.foreground)
                      .child(h.text)
                  )
              )
            )
        )
      )
      .child(
        h_flex()
          .flex_none()
          .gap(6)
          .items_center()
          .child(
            Input.new(this.askInput)
              .flex_1()
              .h(30)
              .px(9)
              .rounded(3)
              .border_1()
              .border_color(t.input)
              .bg(t.background)
              .text_size(11.8)
              .text_color(t.foreground)
          )
          .child(
            h_flex()
              .id("harness-wh-ask")
              .h(30)
              .px(6)
              .flex_none()
              .items_center()
              .justify_center()
              .text_size(11.8)
              .font_semibold()
              .text_color(t.accent)
              .cursor_pointer()
              .hover((s) => s.opacity(0.8))
              .on_click((_e, cx) => this.askCoordinator(cx))
              .child("Ask Sir RWA")
          )
      );
  }
}
