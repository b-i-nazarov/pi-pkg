import type { ImageContent } from "@earendil-works/pi-ai";
import { convertToPng, resizeImage } from "@earendil-works/pi-coding-agent";
import { getNativeClipboard } from "@earendil-works/pi-tui";
import type { Choice } from "./settings.ts";

export async function paste(clipboard = getNativeClipboard()): Promise<ImageContent | string> {
  if (!clipboard) throw new Error("Native clipboard unavailable in this terminal.");
  const bytes = await clipboard.getImage();
  if (!bytes?.length) {
    const text = await clipboard.getText();
    if (text) return text;
    throw new Error("No image or text on the clipboard.");
  }
  if (bytes.length > 20 * 1024 * 1024) throw new Error("Clipboard image exceeds 20 MiB.");
  const png = await convertToPng(Buffer.from(bytes).toString("base64"), "application/octet-stream");
  if (!png) throw new Error("Unsupported clipboard image.");
  return { type: "image", ...png };
}

export async function prepareImages(images: ImageContent[], { model }: Choice) {
  if (!images.length) return [];
  if (!model.input.includes("image")) throw new Error("Text-only model. Use /btw-model or remove images.");
  const limits = model.inputLimits?.images;
  const count = Math.min(4, limits?.maxPerMessage ?? 4, limits?.maxPerRequest ?? 4);
  if (images.length > count) throw new Error(`Remove images: this model accepts ${count}.`);
  const size = limits?.resize;
  const prepared: ImageContent[] = [];
  for (const image of images) {
    const result = await resizeImage(Buffer.from(image.data, "base64"), image.mimeType, {
      maxWidth: Math.min(size?.maxWidth ?? 1568, 1568), maxHeight: Math.min(size?.maxHeight ?? 1568, 1568),
      maxBytes: Math.min(size?.maxBytes ?? 4_000_000, 4_000_000),
    });
    if (!result) throw new Error("Could not resize the pasted image. Try a smaller one.");
    prepared.push({ type: "image", mimeType: result.mimeType, data: result.data });
  }
  return prepared;
}
