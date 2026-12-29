// Top header bar for the embedded real live worker terminal view inside center-stack.
import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import {
  terminals,
  props,
  run,
  theme,
  shared,
  setShared,
  layout,
  checking,
  exec,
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

export default class HarnessWorkerBar extends View {
  init() {
    this.confirmClose = false;
    this.closing = false;
    this.lastAddr = null;
    if (!checking()) {
      setShared("harness.changesCount", null);
    }
  }

  closeWorker(cx, name, addr) {
    if (this.closing) return;
    this.closing = true;
    cx.spawn(async (cx2) => {
      try {
        this.confirmClose = false;
        returnToBoard();
        if (addr) {
          run("terminal.kill", { terminal: addr });
        }
        const args = ["worker", "close", "--name", name || addr];
        if (addr) args.push("--address", addr);
        const res = await exec("herdr-harness", args, { timeout: 15000 });
        if (res.code !== 0) {
          throw new Error((res.stderr || res.stdout || "close failed").slice(0, 160));
        }
        notify({ title: "Worker closed", body: name || addr, level: "info" });
      } catch (err) {
        notify({ title: "Failed to close worker", body: String(err?.message || err), level: "error" });
      } finally {
        this.closing = false;
        cx2.notify();
      }
    });
  }

  stopProcess(cx, name, addr) {
    if (this.closing) return;
    this.closing = true;
    cx.spawn(async (cx2) => {
      try {
        this.confirmClose = false;
        returnToBoard();
        if (addr) {
          run("terminal.kill", { terminal: addr });
        }
        const args = ["process", "stop", "--name", name || addr];
        if (addr) args.push("--address", addr);
        const res = await exec("herdr-harness", args, { timeout: 15000 });
        if (res.code !== 0) {
          throw new Error((res.stderr || res.stdout || "stop failed").slice(0, 160));
        }
        notify({ title: "Process stopped", body: name || addr, level: "info" });
      } catch (err) {
        notify({ title: "Failed to stop process", body: String(err?.message || err), level: "error" });
      } finally {
        this.closing = false;
        cx2.notify();
      }
    });
  }

  render() {
    const t = theme();
    const p = props() ?? {};
    if (p.placeholder) {
      return div().size_full().bg(t.background);
    }

    const treeTerm = findNode(layout(), "worker-live-term")?.content?.terminal || null;
    const addr = shared("harness.activeWorkerAddr") || treeTerm || null;
    if (addr !== this.lastAddr) {
      this.lastAddr = addr;
      this.confirmClose = false;
    }
    const term = addr ? terminals().find((x) => x.address === addr) : null;
    const isProcess =
      shared("harness.activeKind") === "process" ||
      term?.labels?.["harness.role"] === "process";
    const name =
      term?.name ||
      shared("harness.selectedWorker") ||
      addr ||
      (isProcess ? "Process" : "Worker");
    const changesOpen = !findNode(layout(), "worker-changes")?.hidden;
    const cc = shared("harness.changesCount");
    const changesCount =
      cc && typeof cc === "object" ? (cc.addr === addr ? Number(cc.count || 0) : 0) : 0;

    return h_flex()
      .id("harness-worker-bar")
      .size_full()
      .px(12)
      .gap(8)
      .items_center()
      .bg(t.chrome)
      .border_b(1)
      .border_color(t.border)
      .text_size(12)
      .child(
        h_flex()
          .id("harness-wb-back")
          .size(24)
          .flex_none()
          .items_center()
          .justify_center()
          .text_color(t.dim)
          .cursor_pointer()
          .hover((s) => s.text_color(t.foreground))
          .tooltip("Back to Home")
          .on_click((_e, cx) => {
            this.confirmClose = false;
            returnToBoard();
            cx.notify();
          })
          .child(svg("mods/harness-worker-bar/arrow-left.svg").size(14))
      )
      .child(div().w(1).h(16).bg(t.border))
      .child(
        div()
          .font_semibold()
          .text_color(t.foreground)
          .truncate()
          .max_w(180)
          .child(name)
      )
      .child(div().flex_1())
      .when(!isProcess, (el) =>
        el.child(
          h_flex()
            .id("harness-wb-changes")
            .px(4)
            .h(24)
            .flex_none()
            .items_center()
            .text_size(11.5)
            .font_medium()
            .text_color(changesOpen ? t.accent : t.muted)
            .cursor_pointer()
            .hover((s) => s.text_color(t.foreground))
            .on_click(() => run("layout.toggle", { id: "worker-changes" }))
            .child(changesCount > 0 ? `Changes (${changesCount})` : "Changes")
        )
      )
      .when(!this.confirmClose, (el) =>
        el.child(
          h_flex()
            .id("harness-wb-close-worker")
            .size(24)
            .flex_none()
            .items_center()
            .justify_center()
            .text_color(t.dim)
            .cursor_pointer()
            .hover((s) => s.text_color(t.blocked))
            .tooltip(isProcess ? "Stop Process" : "Close Worker")
            .on_click((_e, cx) => {
              this.confirmClose = true;
              cx.notify();
            })
            .child(svg("mods/harness-worker-bar/close.svg").size(13))
        )
      )
      .when(this.confirmClose, (el) =>
        el
          .child(
            h_flex()
              .id("harness-wb-close-confirm")
              .px(4)
              .h(24)
              .flex_none()
              .items_center()
              .text_size(11.5)
              .font_semibold()
              .text_color(t.blocked)
              .cursor_pointer()
              .hover((s) => s.opacity(0.8))
              .on_click((_e, cx) =>
                isProcess ? this.stopProcess(cx, name, addr) : this.closeWorker(cx, name, addr)
              )
              .child("Sure?")
          )
          .child(
            h_flex()
              .id("harness-wb-close-cancel")
              .px(4)
              .h(24)
              .flex_none()
              .items_center()
              .text_size(11.5)
              .text_color(t.dim)
              .cursor_pointer()
              .hover((s) => s.text_color(t.foreground))
              .on_click((_e, cx) => {
                this.confirmClose = false;
                cx.notify();
              })
              .child("Cancel")
          )
      );
  }
}
