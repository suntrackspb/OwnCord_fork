import { LocalAudioTrack, LocalVideoTrack, Track } from "livekit-client";
import {
  APP_AUDIO_PROCESSOR,
  APP_AUDIO_SAMPLE_RATE,
  APP_AUDIO_WORKLET_URL,
} from "../../lib/voice/appAudioTrack";
import { getScreenShareCaptureOptions, type StreamQuality } from "../../lib/voice/videoPresets";
import { setDesktopShareSource } from "../../lib/voice/desktopShareSource";
import type {
  DesktopScreenList,
  DesktopFrameSize,
  DesktopScreenStream,
} from "../../platform/contracts/desktopScreen";
import { frameSize } from "./windowsShareTrack";

async function openSound() {
  const ctx = new AudioContext({ sampleRate: APP_AUDIO_SAMPLE_RATE });
  try {
    await ctx.audioWorklet.addModule(APP_AUDIO_WORKLET_URL);
    const node = new AudioWorkletNode(ctx, APP_AUDIO_PROCESSOR, {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [2],
    });
    const destination = ctx.createMediaStreamDestination();
    node.connect(destination);
    void ctx.resume().catch(() => {});
    const media = destination.stream.getAudioTracks()[0]!;
    const track = new LocalAudioTrack(media, undefined, true);
    track.source = Track.Source.ScreenShareAudio;
    return {
      track,
      port: node.port,
      close() {
        media.stop();
        node.disconnect();
        void ctx.close().catch(() => {});
      },
    };
  } catch (error) {
    await ctx.close().catch(() => {});
    throw error;
  }
}

class MacFrames {
  private readonly canvas = document.createElement("canvas");
  private readonly ctx = this.canvas.getContext("2d", { alpha: false });
  private bitmap: ImageBitmap | null = null;
  private lastDraw = 0;
  constructor(
    private readonly stream: DesktopScreenStream,
    private readonly sound: Awaited<ReturnType<typeof openSound>> | undefined,
  ) {}

  async draw(size: DesktopFrameSize): Promise<boolean> {
    const packet = await this.stream.frame(size);
    const length = new DataView(packet).getUint32(0, true);
    const end = 4 + length;
    if (end > packet.byteLength) throw new DOMException("", "DataError");
    if (this.sound && end < packet.byteLength) {
      const pcm = packet.slice(end);
      // oxlint-disable-next-line require-post-message-target-origin -- transfer to our AudioWorklet
      this.sound.port.postMessage(new Float32Array(pcm), [pcm]);
    }
    if (length) {
      const next = await createImageBitmap(
        new Blob([new Uint8Array(packet, 4, length)], { type: "image/jpeg" }),
      );
      this.bitmap?.close();
      this.bitmap = next;
    }
    if (!this.bitmap || !this.ctx) return false;
    if (length || performance.now() - this.lastDraw >= 1000) {
      if (this.canvas.width !== this.bitmap.width) this.canvas.width = this.bitmap.width;
      if (this.canvas.height !== this.bitmap.height) this.canvas.height = this.bitmap.height;
      this.ctx.drawImage(this.bitmap, 0, 0);
      this.lastDraw = performance.now();
    }
    return true;
  }

  async start(size: DesktopFrameSize): Promise<MediaStreamTrack> {
    const deadline = performance.now() + 4000;
    while (performance.now() < deadline) {
      // oxlint-disable-next-line no-await-in-loop -- wait for this SCStream's first video sample
      if (await this.draw(size)) {
        const media = this.canvas.captureStream().getVideoTracks()[0];
        if (!media) break;
        // The canvas initially painted before the track was attached.
        this.ctx!.drawImage(this.bitmap!, 0, 0);
        void this.pump(media, size);
        return media;
      }
    }
    throw new DOMException("", "NotReadableError");
  }

  private async pump(media: MediaStreamTrack, size: DesktopFrameSize): Promise<void> {
    try {
      while (media.readyState === "live") {
        // oxlint-disable-next-line no-await-in-loop -- one packet in flight per stream
        await this.draw(frameSize(media, size));
      }
    } catch {
      if (media.readyState === "live") {
        media.stop();
        media.dispatchEvent(new Event("ended"));
      }
    } finally {
      this.close();
    }
  }

  close(): void {
    this.bitmap?.close();
    this.sound?.close();
    void this.stream.close().catch(() => {});
  }
}

export async function openMacShare(
  list: DesktopScreenList,
  source: DesktopScreenList["sources"][number],
  quality: StreamQuality,
  fps: number,
  audio: boolean,
) {
  const resolution = getScreenShareCaptureOptions(quality, fps).resolution;
  const size = {
    width: resolution?.width ?? 0,
    height: resolution?.height ?? 0,
    fps: resolution?.frameRate ?? 30,
  };
  const stream = await list.open(source.id, size, audio);
  let frames: MacFrames | undefined;
  try {
    const sound = audio ? await openSound() : undefined;
    frames = new MacFrames(stream, sound);
    const media = await frames.start(size);
    setDesktopShareSource(media, source);
    const track = new LocalVideoTrack(media, undefined, false);
    track.source = Track.Source.ScreenShare;
    return { track, audioTrack: sound?.track };
  } catch (error) {
    if (frames) frames.close();
    else await stream.close().catch(() => {});
    throw error;
  }
}
