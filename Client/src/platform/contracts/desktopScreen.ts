import type { NativeVoiceScreenSource } from "./nativeVoiceVideo";

export interface DesktopFrameSize {
  width: number;
  height: number;
  fps: number;
}
export interface DesktopScreenStream {
  frame(size: DesktopFrameSize): Promise<ArrayBuffer>;
  close(): Promise<void>;
}
export interface DesktopScreenList {
  /** ScreenCaptureKit packets carry a JPEG plus optional stereo PCM. WGC uses raw BGRX. */
  format?: "jpeg-pcm";
  sources: (NativeVoiceScreenSource & { audioLabel: string })[];
  audio: boolean;
  preview(id: string): Promise<string | null>;
  open(id: string, size?: DesktopFrameSize, audio?: boolean): Promise<DesktopScreenStream>;
  close(): Promise<void>;
}
