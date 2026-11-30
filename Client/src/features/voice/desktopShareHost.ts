import { isWindowsDesktop } from "../../lib/hostOs";

/** The Tauri hosts that supply enumerated sources to the web voice room. */
export function hasDesktopSharePicker(): boolean {
  if (__OWNCORD_WEB__) return false;
  if (isWindowsDesktop()) return true;
  return (
    "__TAURI_INTERNALS__" in globalThis &&
    navigator.userAgent.includes("Macintosh") &&
    !navigator.userAgent.includes("Mobile/")
  );
}
