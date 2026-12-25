import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { getSelectPageIndex, Key, matchesKey, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { ModuleSwitch } from "./modules.ts";

export async function showPicker(ctx: ExtensionCommandContext, modules: ModuleSwitch[]) {
  await ctx.ui.custom<void>((tui, theme, keys, done) => {
    let selected = 0;
    let error = "";
    const pageSize = () => Math.max(1, Math.floor((tui.terminal.rows - 9) / 3));

    return {
      capturesViewportInput: true,
      invalidate() {}, // All styling and dimensions are computed at render time.
      render(width) {
        const size = pageSize();
        const start = Math.floor(selected / size) * size;
        const count = modules.filter((mod) => mod.enabled).length;
        const lines = [
          theme.fg("accent", theme.bold("pi-pkg")) + theme.fg("muted", `  ${count}/${modules.length} enabled`),
          "",
        ];
        for (const [i, mod] of modules.slice(start, start + size).entries()) {
          const focus = start + i === selected;
          const marker = focus ? theme.fg("accent", "› ") : "  ";
          const state = mod.enabled ? theme.fg("success", "[on] ") : theme.fg("dim", "[off]");
          lines.push(marker + state + " " + (focus ? theme.bold(mod.id) : mod.id));
          for (const line of wrapTextWithAnsi(mod.description, Math.max(1, width - 8))) {
            lines.push(theme.fg("muted", "        " + line));
          }
        }
        if (error) lines.push(theme.fg("error", error));
        lines.push("", theme.fg("dim", "↑↓ move · Space toggle & save · Enter/Esc close"));
        return lines.map((line) => truncateToWidth(line, width));
      },
      handleInput(data) {
        const page = getSelectPageIndex(keys, data, selected, modules.length, pageSize());
        if (matchesKey(data, Key.space)) {
          try {
            modules[selected]?.toggle(ctx);
            error = "";
          } catch (cause) {
            error = cause instanceof Error ? cause.message : String(cause);
          }
        } else if (keys.matches(data, "tui.select.cancel") || keys.matches(data, "tui.select.confirm")) {
          return done();
        } else if (keys.matches(data, "tui.select.up")) {
          selected = (selected + modules.length - 1) % modules.length;
        } else if (keys.matches(data, "tui.select.down")) {
          selected = (selected + 1) % modules.length;
        } else if (page !== undefined) {
          selected = page;
        } else return;
        tui.requestRender();
      },
    };
  }, { blocked: { kind: "question", message: "Choose pi-pkg modules" } });
}
