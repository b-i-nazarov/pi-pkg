import { createConnection } from "node:net";

let lastSeq = 0;

// Only patch the sidebar token; the official Pi integration owns agent state.
export function reportName(name: string | undefined, env: NodeJS.ProcessEnv = process.env) {
  const { HERDR_ENV, HERDR_SOCKET_PATH: path, HERDR_PANE_ID: pane } = env;
  if (HERDR_ENV !== "1" || !path || !pane) return;
  const seq = lastSeq = Math.max(Date.now() * 1000, lastSeq + 1);
  const params = { pane_id: pane, source: "pi-pkg:auto-name", seq, tokens: { session_name: name ?? null } };
  try {
    const endpoint = process.platform === "win32" ? `\\\\.\\pipe\\${path}` : path;
    const socket = createConnection(endpoint);
    const close = () => socket.destroy();
    socket.once("error", close).once("data", close).setTimeout(500, close);
    socket.once("connect", () => socket.write(JSON.stringify({ id: String(seq), method: "pane.report_metadata", params }) + "\n"));
  } catch { /* Naming a Pi session must work without a running Herdr server. */ }
}
