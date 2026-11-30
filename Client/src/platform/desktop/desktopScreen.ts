import { Resource } from "@tauri-apps/api/core";
import { createLogger } from "../../lib/logger";
import { ipcBytes } from "./ipcBytes";
import { tryInvoke, type NativeResult } from "./nativeInvoke";
import type { DesktopScreenList } from "../contracts/desktopScreen";
export { appAudio } from "./appAudio";

const log = createLogger("desktopScreen");

async function release(resource: Resource): Promise<void> {
  try {
    await resource.close();
  } catch (error) {
    // A renderer teardown can race the close. A failed list cleanup must
    // still hand the live video track back to its owner.
    log.debug("Screen capture resource release failed", error);
  }
}

interface Listing {
  format?: "jpeg-pcm";
  rid: number;
  audio: boolean;
  sources: DesktopScreenList["sources"];
}

function captureResult<T>(result: NativeResult<T>): T {
  if (result.ok) return result.value;
  const reason = result.error.reason;
  if (reason === "permission") throw new DOMException("", "NotAllowedError");
  if (reason === "unsupported") throw new DOMException("", "NotSupportedError");
  throw new DOMException("", reason === "gone" ? "NotFoundError" : "NotReadableError");
}

export async function listShareSources(): Promise<DesktopScreenList> {
  const { rid, sources, audio, format } = captureResult(
    await tryInvoke<Listing>("desktop_screen_list"),
  );
  const list = new Resource(rid);
  return {
    sources,
    format,
    audio,
    close: () => release(list),
    async preview(id) {
      const result = await tryInvoke<string>("desktop_screen_preview", {
        list: rid,
        index: Number(id),
      });
      return result.ok ? result.value : null;
    },
    async open(id, initialSize, sound) {
      const stream = new Resource(
        captureResult(
          await tryInvoke<number>("desktop_screen_open", {
            list: rid,
            index: Number(id),
            ...(initialSize && { size: initialSize, audio: sound === true }),
          }),
        ),
      );
      return {
        frame: async (size) => {
          const result = await tryInvoke<ArrayBuffer | number[]>("desktop_screen_frame", {
            rid: stream.rid,
            ...size,
          });
          return ipcBytes(captureResult(result)).buffer;
        },
        close: () => release(stream),
      };
    },
  };
}
