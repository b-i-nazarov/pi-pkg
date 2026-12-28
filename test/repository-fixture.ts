import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { gitEnv, maxBytes } from "../src/modules/agent-memory/store.ts";

export const note = (title: string) => `---\nkind: gotcha\ntags: [pi, testing]\nsummary: ${title} summary\n---\n# ${title}\nCafé *[literal]* --fetch\n## Source\nSynthetic\n`;
export const shared = "shared/knowledge/example.md";
export const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=Fixture",
  "-c", "user.email=fixture@localhost", ...args], { cwd, encoding: "utf8", env: gitEnv(), timeout: 8000 }).trim();

export function fixture(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pkg-repository-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const origin = join(dir, "origin.git"), seed = join(dir, "seed");
  mkdirSync(join(seed, "shared/knowledge"), { recursive: true });
  git(seed, "init", "-q", "-b", "main");
  writeFileSync(join(seed, ".gitignore"), "/knowledge/\n/memory/\n/projects/\n/journal/\n");
  writeFileSync(join(seed, shared), note("Shared"));
  writeFileSync(join(seed, "shared/knowledge/TAGS.md"), note("Ignored vocabulary"));
  writeFileSync(join(seed, "shared/knowledge/large.md"), note("Large") + "x".repeat(maxBytes));
  writeFileSync(join(seed, "shared/knowledge/raw.md"), note("Binary") + "\0");
  symlinkSync("example.md", join(seed, "shared/knowledge/link.md"));
  git(seed, "add", "--", ".gitignore", "shared");
  git(seed, "commit", "-qm", "shared fixture");
  git(dir, "clone", "--bare", "-q", seed, origin);
  function clone(device: string, folder = device) {
    const root = join(dir, folder);
    git(dir, "clone", "-q", origin, root);
    git(root, "config", "--local", "memory.machine", device);
    git(root, "config", "--local", "memory.syncOrigin", origin);
    return root;
  }
  return { origin, dir, clone };
}
