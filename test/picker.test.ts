import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { type Component, getKeybindings, visibleWidth } from "@earendil-works/pi-tui";
import { showPicker } from "../src/picker.ts";

test("/pkg lists descriptions, moves selection and toggles with Space without closing", async () => {
  const modules = ["first", "second"].map((id) => ({
    id, description: `Description of ${id}`, enabled: false,
    toggle() { this.enabled = !this.enabled; },
  }));
  let closed = false;
  const tui = { terminal: { rows: 24 }, requestRender() {} };
  const theme = { bold: String, fg: (_color: string, text: string) => text };
  const ctx = {
    ui: {
      custom(factory: (...args: unknown[]) => Component) {
        const picker = factory(tui, theme, getKeybindings(), () => { closed = true; });
        const display = () => picker.render(80).join("\n");
        assert.match(display(), /Description of first/);
        assert.match(display(), /Description of second/);
        picker.handleInput!("\x1b[B");
        picker.handleInput!(" ");
        assert.deepEqual(modules.map((mod) => mod.enabled), [false, true]);
        assert.match(display(), /1\/2 enabled/);
        assert.equal(closed, false);
        picker.handleInput!("\x1b[A");
        picker.handleInput!(" ");
        assert.match(display(), /2\/2 enabled/);
        for (const width of [12, 32, 80]) {
          assert.ok(picker.render(width).every((line) => visibleWidth(line) <= width));
        }
        picker.handleInput!("\x1b");
      },
    },
  } as unknown as ExtensionCommandContext;
  await showPicker(ctx, modules);
  assert.equal(closed, true);
});
