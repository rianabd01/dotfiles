// Minimal pane header without a close button. Shows "Sir RWA" badge only on coordinator panes.
import { View, div, svg, image } from "gpui-kit";
import { h_flex } from "gpui-base";
import { panes, terminals, props, run, theme, home } from "herdr";

function icon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint
    ? svg(p.icon).size(size).flex_none().text_color(color)
    : image(p.icon).w(size).h(size).flex_none();
}

function folder(cwd) {
  if (!cwd) return "";
  const h = home();
  return cwd === h ? "~" : cwd.startsWith(h + "/") ? "~" + cwd.slice(h.length) : cwd;
}

export default class HarnessPane extends View {
  init() {
    this.hovered = false;
  }

  button(t, id, iconName, command, args, tip) {
    return div()
      .id(id)
      .p(4)
      .text_color(t.dim)
      .cursor_pointer()
      .hover((s) => s.text_color(t.foreground))
      .when(Boolean(tip), (el) => el.tooltip(tip))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        run(command, args);
      })
      .child(svg(`mods/pane/${iconName}.svg`).size(13));
  }

  render() {
    const t = theme();
    const pProps = props() ?? {};
    if (pProps.spacer) {
      return div().size_full().bg(t.chrome);
    }
    const paneId = pProps.pane;
    const all = panes();
    const p = all.find((x) => x.pane === paneId);
    if (!p) {
      return h_flex().size_full().px(12).items_center().bg(t.chrome).text_size(12).text_color(t.dim).child("Terminal");
    }
    const term = terminals().find((x) => x.address === p.terminal) || null;
    const isCoordinator =
      term?.labels?.["harness.role"] === "coordinator" ||
      String(p.name || "").toLowerCase() === "sir rwa";
    const cleanTitle =
      p.title && p.title !== p.terminal && !/^t\d+$/.test(p.title) ? p.title : null;
    const name =
      p.name ||
      ((p.program?.agent || p.program?.shell) && p.program.name) ||
      cleanTitle ||
      "Terminal";
    const pic = icon(p.program, 14, p.focused ? t.foreground : t.dim);
    const st = p.status;

    return h_flex()
      .id(`harness-pane-head-${paneId}`)
      .size_full()
      .px(12)
      .gap(8)
      .items_center()
      .bg(t.background)
      .border_b(1)
      .border_color(t.border)
      .text_size(12.2)
      .on_hover((hovered, cx) => {
        this.hovered = hovered;
        cx.notify();
      })
      .on_click(() => run("pane.focus", { pane: paneId }))
      .when(Boolean(pic), (el) =>
        el.child(div().flex_none().opacity(p.focused ? 1 : 0.7).child(pic))
      )
      .child(
        div()
          .flex_none()
          .truncate()
          .max_w(200)
          .font_semibold()
          .text_color(p.focused ? t.foreground : t.muted)
          .child(name)
      )
      .when(isCoordinator, (el) =>
        el.child(
          div()
            .flex_none()
            .px(6)
            .h(18)
            .flex()
            .items_center()
            .rounded(3)
            .bg(t.accent + "22")
            .text_size(10.5)
            .font_medium()
            .text_color(t.accent)
            .child("Sir RWA")
        )
      )
      .child(
        div()
          .flex_1()
          .min_w(0)
          .truncate()
          .text_size(11.5)
          .text_color(t.dim)
          .child(p.branch ? `${folder(p.cwd)} · ${p.branch}` : folder(p.cwd))
      )
      .when(st === "working", (el) =>
        el.child(
          svg("mods/workspace-chrome/spinner.svg")
            .size(12)
            .flex_none()
            .text_color(t.working)
            .spin(900)
        )
      )
      .when(st === "blocked", (el) =>
        el.child(
          div()
            .flex_none()
            .px(6)
            .h(18)
            .flex()
            .items_center()
            .rounded(3)
            .bg(t.blocked + "26")
            .text_size(10.5)
            .font_semibold()
            .text_color(t.blocked)
            .child("Needs Input")
        )
      )
      .when(st === "done", (el) =>
        el.child(div().size(7).flex_none().rounded(4).bg(t.done))
      )
      .when(this.hovered, (el) =>
        el
          .child(
            this.button(
              t,
              `harness-ph-d-${paneId}`,
              "split-down",
              "pane.split",
              { direction: "down", pane: paneId },
              "Split down"
            )
          )
          .child(
            this.button(
              t,
              `harness-ph-z-${paneId}`,
              p.zoomed ? "unzoom" : "zoom",
              "pane.zoom",
              { pane: paneId },
              p.zoomed ? "Unzoom" : "Zoom"
            )
          )
      );
  }
}
