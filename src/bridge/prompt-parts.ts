import { readFile } from "node:fs/promises";
import { mimeTypeFromExtension, type PromptInput } from "@get-bb/plugin-sdk/provider-bridge";
import { DaemonError } from "./daemon-client.js";

const dataUrl = /^data:([^;,]+);base64,(.+)$/s;
const REMOTE_IMAGE_MAX_BYTES = 10 * 1024 * 1024,
  REMOTE_IMAGE_TIMEOUT_MS = 15_000;

export interface DaemonImage {
  type: "image";
  data: string;
  mimeType: string;
}

/** A bb turn's input as the daemon takes it: the text (attached files named) and the images. */
export async function promptParts(input: PromptInput[]): Promise<{ text: string; images: DaemonImage[] }> {
  const text: string[] = [],
    images: DaemonImage[] = [];
  for (const part of input) {
    if (part.type === "text") text.push(part.text);
    else if (part.type === "localFile") text.push(`[Attached file: ${part.path}]`);
    else if (part.type === "localImage")
      images.push({
        type: "image",
        data: (await readFile(part.path)).toString("base64"),
        mimeType: mimeTypeFromExtension(part.path),
      });
    else {
      const inline = dataUrl.exec(part.url);
      if (inline) images.push({ type: "image", data: inline[2]!, mimeType: inline[1]! });
      else {
        const response = await fetch(part.url, { signal: AbortSignal.timeout(REMOTE_IMAGE_TIMEOUT_MS) });
        const bytes = Buffer.from(await response.arrayBuffer());
        if (bytes.length > REMOTE_IMAGE_MAX_BYTES)
          throw new DaemonError("image_too_large", `${part.url} is ${bytes.length} bytes`);
        images.push({
          type: "image",
          data: bytes.toString("base64"),
          mimeType: response.headers.get("content-type")?.split(";")[0] || "image/png",
        });
      }
    }
  }
  return { text: text.join(""), images };
}
