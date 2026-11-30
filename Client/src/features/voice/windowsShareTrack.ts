import { LocalVideoTrack, Track } from "livekit-client";
import type { DesktopFrameSize, DesktopScreenStream } from "../../platform/contracts/desktopScreen";
import { setDesktopShareSource } from "../../lib/voice/desktopShareSource";
import { getScreenShareCaptureOptions, type StreamQuality } from "../../lib/voice/videoPresets";

interface GeneratedTrack extends MediaStreamTrack {
  writable: WritableStream<VideoFrame>;
}
type Generator = new (init: { kind: "video" }) => GeneratedTrack;

function constraintValue(value: ConstrainDouble | undefined, fallback: number): number {
  return typeof value === "number" ? value : (value?.max ?? value?.ideal ?? fallback);
}

/** Live quality changes use the same applyConstraints call as a display track.
 * Read the resulting constraints on each pull, including removal of size caps. */
export function frameSize(track: MediaStreamTrack, defaults: DesktopFrameSize): DesktopFrameSize {
  const { width, height, frameRate } = track.getConstraints();
  if (width === undefined && height === undefined && frameRate === undefined) return defaults;
  return {
    width: constraintValue(width, 0),
    height: constraintValue(height, 0),
    fps: constraintValue(frameRate, defaults.fps),
  };
}

async function writeFrame(
  bytes: ArrayBuffer,
  writer: WritableStreamDefaultWriter<VideoFrame>,
): Promise<void> {
  const header = new DataView(bytes);
  const frame = new VideoFrame(new Uint8Array(bytes, 8), {
    format: "BGRX",
    codedWidth: header.getUint32(0, true),
    codedHeight: header.getUint32(4, true),
    timestamp: Math.round(performance.now() * 1000),
  });
  try {
    await writer.write(frame);
  } finally {
    frame.close();
  }
}

export async function openWindowsTrack(
  stream: DesktopScreenStream,
  source: {
    kind: "screen" | "window";
    title: string;
    audioLabel: string;
  },
  quality: StreamQuality,
  fps: number,
): Promise<LocalVideoTrack> {
  let media: GeneratedTrack | undefined;
  try {
    const generator = (window as Window & { MediaStreamTrackGenerator?: Generator })
      .MediaStreamTrackGenerator;
    if (!generator) throw new DOMException("", "NotSupportedError");
    media = new generator({ kind: "video" });
    const writer = media.writable.getWriter();
    const resolution = getScreenShareCaptureOptions(quality, fps).resolution;
    const size = {
      width: resolution?.width ?? 0,
      height: resolution?.height ?? 0,
      fps: resolution?.frameRate ?? 30,
    };
    const first = await stream.frame(size);
    // A newly opened source may still be drawing its first frame.
    const deadline = performance.now() + 3000;
    let bytes = first;
    while (bytes.byteLength === 0 && performance.now() < deadline) {
      // oxlint-disable-next-line no-await-in-loop -- one native read at a time
      bytes = await stream.frame(size);
    }
    if (bytes.byteLength === 0) throw new DOMException("", "NotFoundError");
    await writeFrame(bytes, writer);
    const track = new LocalVideoTrack(media, undefined, false);
    track.source = Track.Source.ScreenShare;
    setDesktopShareSource(media, source);
    void pump(media, stream, writer, size, bytes);
    return track;
  } catch (err) {
    media?.stop();
    await stream.close();
    throw err;
  }
}

async function pump(
  media: GeneratedTrack,
  stream: DesktopScreenStream,
  writer: WritableStreamDefaultWriter<VideoFrame>,
  size: DesktopFrameSize,
  lastFrame: ArrayBuffer,
): Promise<void> {
  let lastWrite = performance.now();
  try {
    while (media.readyState === "live") {
      // oxlint-disable-next-line no-await-in-loop -- pull only after the previous frame drains
      const bytes = await stream.frame(frameSize(media, size));
      if (bytes.byteLength) lastFrame = bytes;
      // WGC can stop producing frames on a static desktop. A viewer joining
      // later still needs a keyframe of what is on screen.
      if (
        (bytes.byteLength || performance.now() - lastWrite >= 1000) &&
        media.readyState === "live"
      ) {
        // oxlint-disable-next-line no-await-in-loop -- backpressure bounds native frame memory
        await writeFrame(lastFrame, writer);
        lastWrite = performance.now();
      }
    }
  } catch {
    if (media.readyState === "live") {
      media.stop();
      media.dispatchEvent(new Event("ended"));
    }
  } finally {
    writer.releaseLock();
    await stream.close().catch(() => {});
  }
}
