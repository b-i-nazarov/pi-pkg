import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { ImageContent } from "@earendil-works/pi-ai";
import { convertToPng, resizeImage } from "@earendil-works/pi-coding-agent";
import { getNativeClipboard } from "@earendil-works/pi-tui";
import type { Choice } from "./settings.ts";

const maxBytes = 20 * 1024 * 1024;
const imageName = /\.(?:png|jpe?g|webp|gif|bmp)$/i;
type Files = { paths: string[] } | { png: Buffer };

// Cmd+V normally arrives as bracketed paste. Only read the clipboard for a
// forwarded key or Pi's explicit image action, never for ordinary terminal text.
export async function paste(commandV: boolean, clipboard = getNativeClipboard()): Promise<Files | { text: string }> {
  if (!clipboard) throw new Error("Native clipboard unavailable in this terminal.");
  const paths = await clipboard.getFilePaths?.();
  if (paths?.length) {
    if (paths.some(path => !isAbsolute(path) || /\p{Cc}/u.test(path))) throw new Error("Invalid clipboard file path.");
    return { paths };
  }
  if (commandV) {
    const text = await clipboard.getText();
    if (text) return { text };
  }
  const bytes = await clipboard.getImage();
  if (!bytes?.length) throw new Error("No file or image. Use terminal paste for text.");
  if (bytes.length > maxBytes) throw new Error("Clipboard image exceeds 20 MiB.");
  const png = await convertToPng(Buffer.from(bytes).toString("base64"), "application/octet-stream");
  if (!png) throw new Error("Unsupported clipboard image.");
  return { png: Buffer.from(png.data, "base64") };
}

function screenshot(path: string, png: Buffer) {
  if (png.length > maxBytes) throw new Error("Clipboard image exceeds 20 MiB.");
  const fd = openSync(path, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, png);
      return fstatSync(fd);
    } finally { closeSync(fd); }
  } catch (error) {
    try { unlinkSync(path); } catch { /* Best effort on a failed write. */ }
    throw error;
  }
}

function sameFile(a: Stats, b: Stats) {
  return a.dev === b.dev && a.ino === b.ino;
}

// Keep the grant tied to a native file paste, not to arbitrary path-like text
// in the prompt. Only files created by this draft are ours to unlink.
export class DraftImages {
  private paths = new Map<string, { temporary: boolean; file?: Stats }>();

  private references(text: string) {
    // Consume complete pasted paths, longest first: "a.png copy.png" is one
    // name, not a reference to both files. Keep the order of the edited draft.
    const ordered = [...this.paths.keys()].sort((a, b) => b.length - a.length);
    const found = new Set<string>();
    if (!ordered.length) return found;
    let end = 0;
    for (const match of text.matchAll(/(?:^|[\s"'`(\[{])(?=\/|[a-z]:\\|\\\\)/gi)) {
      const start = match.index! + match[0].length;
      if (start < end) continue;
      const path = ordered.find(p => text.startsWith(p, start) && /^[.,!?;:"'`)\]}]*(?:\s|$)/.test(text.slice(start + p.length)));
      if (path) { found.add(path); end = start + path.length; }
    }
    return found;
  }

  insert(files: Files, draft: string) {
    this.prune(draft);
    const paths = "paths" in files ? files.paths : [join(tmpdir(), `pi-clipboard-${randomUUID()}.png`)];
    const images = paths.filter(path => imageName.test(path));
    const current = [...this.paths.keys()].filter(path => imageName.test(path));
    if (new Set([...current, ...images]).size > 4) throw new Error("Up to four images per message.");
    if ("png" in files) {
      const path = paths[0]!;
      this.paths.set(path, { temporary: true, file: screenshot(path, files.png) });
    } else {
      const originals = new Map(images.map(path => [path, lstatSync(path)]));
      for (const path of paths) {
        if (!this.paths.get(path)?.temporary) this.paths.set(path, { temporary: false, file: originals.get(path) });
      }
    }
    return paths;
  }

  prune(draft: string) {
    const keep = this.references(draft);
    for (const [path, source] of this.paths) {
      if (keep.has(path)) continue;
      if (source.temporary && source.file) {
        try {
          if (sameFile(source.file, lstatSync(path))) unlinkSync(path);
        } catch { /* Already removed or unavailable. */ }
      }
      this.paths.delete(path);
    }
  }
  clear() { this.prune(""); }

  async prepare(text: string, { model }: Choice, signal: AbortSignal) {
    const paths = [...this.references(text)].filter(path => imageName.test(path));
    if (!paths.length) return [];
    if (!model.input.includes("image")) throw new Error("Text-only model. Use /btw-model or remove image paths.");
    const limits = model.inputLimits?.images;
    const count = Math.min(4, limits?.maxPerMessage ?? 4, limits?.maxPerRequest ?? 4);
    if (paths.length > count) throw new Error(`Remove images: this model accepts ${count}.`);
    const size = limits?.resize;
    const prepared: ImageContent[] = [];
    for (const path of paths) {
      signal.throwIfAborted();
      const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = await handle.stat();
        const original = this.paths.get(path)?.file;
        if (!original || !sameFile(original, stat) || original.mtimeMs !== stat.mtimeMs || original.size !== stat.size) {
          throw new Error("Pasted image changed. Paste it again.");
        }
        if (!stat.isFile() || stat.size > maxBytes) throw new Error("Expected an image file up to 20 MiB.");
        const bytes = Buffer.alloc(stat.size);
        const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
        if (bytesRead !== bytes.length) throw new Error("Pasted image changed. Paste it again.");
        const type = path.split(".").pop()!.toLowerCase().replace(/^jpg$/, "jpeg");
        const result = await resizeImage(bytes, `image/${type}`, {
          maxWidth: Math.min(size?.maxWidth ?? 1568, 1568), maxHeight: Math.min(size?.maxHeight ?? 1568, 1568),
          maxBytes: Math.min(size?.maxBytes ?? 4_000_000, 4_000_000),
        });
        if (!result) throw new Error("Could not read the pasted image. Check its format and size.");
        prepared.push({ type: "image", mimeType: result.mimeType, data: result.data });
      } finally { await handle.close(); }
    }
    return prepared;
  }
}
