/** Native video tracks bridged through the webview have no OS label or displaySurface.
 * Keep picker metadata local to the selected track for the stream card and audio. */
const sourceKey = Symbol("desktopShareSource");
interface SourceInfo {
  kind: "screen" | "window";
  title: string;
  audioLabel: string;
}
type SelectedTrack = MediaStreamTrack & { [sourceKey]?: SourceInfo };

export function setDesktopShareSource(
  track: SelectedTrack,
  { kind, title, audioLabel }: SourceInfo,
): void {
  track[sourceKey] = { kind, title, audioLabel };
}

export function desktopShareSource(track: SelectedTrack): SourceInfo | undefined {
  return track[sourceKey];
}
