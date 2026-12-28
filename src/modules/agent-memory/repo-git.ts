import { realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { gitEnv, maxBytes, run, stat } from "./store.ts";

export const deviceName = /^[a-z0-9][a-z0-9_-]{0,47}$/;
interface Options { input?: string; index?: string; signal?: AbortSignal; network?: boolean }

/** A dedicated clone. Only transfer commands get a transport or credentials. */
export class RepoGit {
  readonly root: string;
  readonly meta: string;
  device = "";
  private origin = "";
  get identity() { return `${this.device}\n${this.origin}`; }
  constructor(root: string) {
    this.root = root;
    this.meta = join(root, ".git");
  }
  checkDirectory() {
    if (!stat(this.meta)?.isDirectory() || realpathSync(this.meta) !== this.meta || stat(join(this.meta, "commondir"))) {
      throw new Error("Use a dedicated physical clone, not a symlink or linked worktree");
    }
  }
  async raw(args: string[], { input, index, signal, network }: Options = {}) {
    this.checkDirectory();
    signal?.throwIfAborted();
    const https = this.origin.startsWith("https://");
    const env = { ...gitEnv(), GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0", GH_PROMPT_DISABLED: "1",
      GIT_ALLOW_PROTOCOL: network ? (https ? "https" : "file") : "", ...(index && { GIT_INDEX_FILE: index }) };
    const command = run("git", ["--no-pager", "--no-replace-objects", ...(args[0] === "check-ignore" ? [] : ["--literal-pathspecs"]),
      `--git-dir=${this.meta}`, `--work-tree=${this.root}`,
      "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "commit.gpgSign=false", "-c", "user.name=pi agent-memory",
      "-c", "user.email=agent-memory@localhost", "-c", "http.followRedirects=false", "-c", "protocol.version=2",
      ...(network && https ? ["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential"] : []), ...args],
      { cwd: this.root, env, signal, encoding: "buffer", timeout: 8000, maxBuffer: 8 * maxBytes, killSignal: "SIGKILL" });
    // Don't include Git stderr, command arguments or credentials in tool errors.
    command.child.stdin?.on("error", () => {}).end(input);
    try { return (await command).stdout; }
    catch { signal?.throwIfAborted(); throw new Error(`Memory Git ${args[0]} failed`); }
  }
  async text(args: string[], options?: Options) { return (await this.raw(args, options)).toString().trimEnd(); }

  async verify() {
    this.checkDirectory();
    const config = (key: string) => this.text(["config", "--local", "--get-all", key]).catch(() => {
      throw new Error(`Check clone-local ${key} before enabling repository sync`);
    });
    const [device, origin, fetch, push, head] = await Promise.all([
      config("memory.machine"), config("memory.syncOrigin"),
      this.text(["remote", "get-url", "--all", "origin"]), this.text(["remote", "get-url", "--push", "--all", "origin"]),
      this.text(["symbolic-ref", "HEAD"]),
    ]);
    if (head !== "refs/heads/main") throw new Error("Leave the memory clone checked out on main");
    if (!deviceName.test(device) || (this.device && device !== this.device)) throw new Error("Invalid or changed memory.machine");
    if (!origin || /[\s\x00-\x1f]/.test(origin) || origin !== fetch || origin !== push || (this.origin && origin !== this.origin)) {
      throw new Error("Expected a single origin matching memory.syncOrigin for fetch and push");
    }
    if (!/^https:\/\/github\.com\/[a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+$/.test(origin) && !isAbsolute(origin)) {
      throw new Error("Use a private GitHub HTTPS origin or an absolute path to a local bare repository");
    }
    this.device = device;
    this.origin = origin;
  }
  async githubInfo(name: string, signal: AbortSignal): Promise<{ nameWithOwner: string; visibility: string }> {
    const { stdout } = await run("gh", ["repo", "view", `github.com/${name}`, "--json", "visibility,nameWithOwner"], {
      cwd: this.root, signal, env: { ...gitEnv(), GH_PROMPT_DISABLED: "1" }, timeout: 6000, killSignal: "SIGKILL",
    }).catch(() => { throw new Error("Cannot confirm private GitHub origin"); });
    return JSON.parse(stdout);
  }

  async transfer(commit: string | undefined, signal: AbortSignal) {
    signal.throwIfAborted();
    await this.verify();
    signal.throwIfAborted();
    if (isAbsolute(this.origin)) {
      if (realpathSync(this.origin) !== this.origin || !stat(join(this.origin, "objects"))?.isDirectory()) throw new Error("Invalid local remote");
    } else {
      const name = this.origin.slice("https://github.com/".length).replace(/\.git$/, "");
      const repo = await this.githubInfo(name, signal);
      if (repo.visibility !== "PRIVATE" || repo.nameWithOwner !== name) throw new Error("Cannot confirm private GitHub origin");
    }
    const args = commit
      ? ["push", "--no-follow-tags", "--recurse-submodules=no", this.origin, `${commit}:refs/heads/machine/${this.device}`]
      : ["fetch", "--no-tags", "--no-recurse-submodules", "--no-auto-maintenance", "--prune", "--atomic", this.origin,
          "+refs/heads/main:refs/remotes/origin/main", "+refs/heads/machine/*:refs/remotes/origin/machine/*"];
    await this.raw(args, { network: true, signal });
  }
}
