import { createLocalScreenTracks, LocalVideoTrack, LocalAudioTrack } from "livekit-client";
import { getScreenShareCaptureOptions } from "../../lib/voice/videoPresets";
import { desktop } from "../../platform/desktop";
import type { StreamQuality } from "../../lib/voice/videoPresets";
import { getScreenSourcePicker, type ScreenSourcePicker } from "./native/screenPickerSlot";
import { PICKER_DISMISSED } from "../../lib/hostOs";
import type { DesktopScreenList } from "../../platform/contracts/desktopScreen";
import { openWindowsTrack } from "./windowsShareTrack";

interface DesktopPick {
  quality: StreamQuality;
  fps: number;
  appAudioOn: boolean;
  track: LocalVideoTrack;
  audioTrack?: LocalAudioTrack;
}

export async function pickDesktopShare(
  picker: ScreenSourcePicker,
  quality: StreamQuality,
  fps: number,
  sourceOnly: boolean,
  stale: () => boolean,
  previousAudio = true,
): Promise<DesktopPick | null> {
  const listSources = desktop.listShareSources;
  if (!listSources) throw new DOMException("", "NotSupportedError");
  let sourceGone = false;
  let audio = previousAudio;
  while (!stale()) {
    // oxlint-disable-next-line no-await-in-loop -- re-enumerate only after a vanished source
    const list = await listSources().catch((err: unknown) => {
      if (err instanceof DOMException && err.name === "NotSupportedError") return null;
      throw err;
    });
    if (!list) {
      return legacyMacShare(quality, fps, stale);
    }
    try {
      if (stale()) return null;
      // oxlint-disable-next-line no-await-in-loop -- each retry needs a fresh explicit choice
      const pick = await picker({
        sources: list.sources,
        portal: false,
        desktopPicker: true,
        sourceOnly,
        sourceGone,
        preview: list.preview,
        audioAvailable: list.audio,
        defaultAudio: audio,
        defaultQuality: quality,
        defaultFps: fps,
      });
      if (!pick || stale()) return null;
      quality = pick.quality;
      fps = pick.fps;
      audio = list.audio && (pick.audio ?? audio);
      // oxlint-disable-next-line no-await-in-loop -- open exactly the confirmed source
      const tracks = await openPick(list, pick.source, quality, fps, audio);
      if (stale()) {
        tracks.track.stop();
        tracks.audioTrack?.stop();
        return null;
      }
      return { ...tracks, quality, fps, appAudioOn: audio };
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "NotFoundError")) throw error;
      sourceGone = true;
    } finally {
      // oxlint-disable-next-line no-await-in-loop -- release this picker's OS items before relisting
      await list.close();
    }
  }
  return null;
}

async function legacyMacShare(quality: StreamQuality, fps: number, stale: () => boolean) {
  if (stale()) return null;
  const tracks = await createLocalScreenTracks(getScreenShareCaptureOptions(quality, fps));
  const track = tracks.find((t) => t instanceof LocalVideoTrack);
  if (stale() || !track) {
    for (const t of tracks) t.stop();
    return null;
  }
  return {
    track,
    quality,
    fps,
    appAudioOn: false,
    audioTrack: tracks.find((t) => t instanceof LocalAudioTrack),
  };
}

export async function pickReplacementTracks(
  quality: StreamQuality,
  fps: number,
  stale: () => boolean,
  previousAudio = true,
) {
  const picker = getScreenSourcePicker();
  const pick = picker && (await pickDesktopShare(picker, quality, fps, true, stale, previousAudio));
  if (!pick) throw new DOMException(PICKER_DISMISSED, "NotAllowedError");
  return [pick.track, ...(pick.audioTrack ? [pick.audioTrack] : [])];
}

async function openPick(
  list: DesktopScreenList,
  id: string,
  quality: StreamQuality,
  fps: number,
  audio: boolean,
): Promise<Pick<DesktopPick, "track" | "audioTrack">> {
  const source = list.sources.find((row) => row.id === id);
  if (!source) throw new DOMException("", "NotFoundError");
  if (list.format === "jpeg-pcm") {
    const { openMacShare } = await import("./macShareTrack");
    return openMacShare(list, source, quality, fps, audio);
  }
  return { track: await openWindowsTrack(await list.open(id), source, quality, fps) };
}
