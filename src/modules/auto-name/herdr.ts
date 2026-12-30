import { createConnection } from "node:net";

let lastSeq = 0;

function nextSeq() {
  lastSeq = Math.max(Date.now() * 1000, lastSeq + 1);
  return lastSeq;
}

interface Tab { tab_id: string; label: string; pane_count: number }
interface Result {
  pane?: { workspace_id: string; tab_id: string };
  tabs?: Tab[];
  tab?: Tab;
}

async function request(path: string, method: string, params: object, signal: AbortSignal): Promise<Result | undefined> {
  if (signal.aborted) return;
  const id = String(nextSeq());
  try {
    const socket = createConnection({ path, signal }).setEncoding("utf8");
    try {
      socket.write(JSON.stringify({ id, method, params }) + "\n");
      let line = "";
      for await (const chunk of socket) {
        line += chunk;
        if (line.length > 256_000) return;
        const end = line.indexOf("\n");
        if (end < 0) continue;
        const reply = JSON.parse(line.slice(0, end));
        if (reply.id === id) return reply.result;
        return;
      }
    } finally { socket.destroy(); }
  } catch { /* Pi naming also works if Herdr is unavailable. */ }
}

export function herdrReporter(env: NodeJS.ProcessEnv = process.env) {
  const { HERDR_ENV, HERDR_SOCKET_PATH: path, HERDR_PANE_ID: paneId } = env;
  if (HERDR_ENV !== "1" || !path || !paneId) return async (_name: string | undefined) => {};
  const endpoint = process.platform === "win32" ? `\\\\.\\pipe\\${path}` : path;
  let owned: { tabId: string; label: string } | undefined;

  let latest = 0;

  async function syncTab(name: string | undefined, seq: number, signal: AbortSignal) {
    if (!name && !owned) return;
    // A moved pane retains its launch-time HERDR_TAB_ID. Resolve its live tab.
    const currentPane = async () => (await request(endpoint, "pane.get", { pane_id: paneId }, signal))?.pane;
    const pane = await currentPane();
    if (!pane?.tab_id || !pane.workspace_id) return;
    const tabs = (await request(endpoint, "tab.list", { workspace_id: pane.workspace_id }, signal))?.tabs;
    if (!Array.isArray(tabs)) return;
    // The display number is the position, not Herdr's stable tab.number.
    const index = tabs.findIndex(tab => tab.tab_id === pane.tab_id);
    const tab = tabs[index];
    if (!tab || tab.pane_count !== 1) return;
    const position = String(index + 1);
    if (owned?.tabId !== tab.tab_id || owned.label !== tab.label) owned = undefined;
    if (!owned && tab.label !== position) return;
    const label = name || position;
    if (label === tab.label || /[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(label)) return;
    // Moving a pane out of a split can leave the old tab with one unrelated pane.
    if ((await currentPane())?.tab_id !== tab.tab_id || seq !== latest) return;
    const result = await request(endpoint, "tab.rename", { tab_id: tab.tab_id, label }, signal);
    if (result?.tab?.tab_id === tab.tab_id && result.tab.label === label) {
      owned = name ? { tabId: tab.tab_id, label } : undefined;
    }
  }

  // Finish any in-flight rename before cleanup. Skip superseded updates so
  // shutdown waits for at most one current request and one final clear.
  let pending = Promise.resolve();
  return (name: string | undefined) => {
    const seq = latest = nextSeq();
    pending = pending.then(async () => {
      if (seq !== latest) return;
      const signal = AbortSignal.timeout(500);
      const params = { pane_id: paneId, source: "pi-pkg:auto-name", seq, tokens: { session_name: name ?? null } };
      await Promise.all([request(endpoint, "pane.report_metadata", params, signal), syncTab(name, seq, signal)]);
    }).catch(() => {});
    return pending;
  };
}
