import { join } from "node:path";
import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { createSwitches } from "./modules.ts";
import { agentMemory } from "./modules/agent-memory/index.ts";
import { openaiWebSearch } from "./modules/openai-web-search.ts";
import { showPicker } from "./picker.ts";

export default function piPkg(pi: ExtensionAPI) {
  const switches = createSwitches(pi, [openaiWebSearch, agentMemory(pi)], join(getAgentDir(), "pi-pkg.json"));
  pi.registerCommand("pkg", {
    description: "List and toggle pi-pkg modules",
    async handler(_args, ctx) {
      if (ctx.mode !== "tui") {
        ctx.ui.notify("/pkg requires Pi's interactive terminal.", "warning");
        return;
      }
      await showPicker(ctx, switches);
    },
  });
}
