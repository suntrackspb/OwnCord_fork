/**
 * ScreenSharePicker — the "ask before you share" dialog (design state 12).
 *
 * Windows, macOS with ScreenCaptureKit and Linux/X11 share the same source
 * grid and settings. The host supplies local thumbnails until Go Live.
 * Wayland opens the system portal directly with saved preferences. The web
 * client keeps its quality step before the browser's getDisplayMedia picker.
 *
 * Built on `createModal`, so it carries the shared dialog contract (role,
 * modal, focus trap, Escape, focus restore). All copy lives in the `voice`
 * catalog.
 *
 * Registered from the UI side (`MainPage` -> `screenPickerSlot.ts`) and loaded
 * on demand; the native picker adapter is a lower layer and may not import
 * this component directly.
 */

import { createElement, appendChildren, setText } from "@lib/dom";
import { createIcon } from "@lib/icons";
import { createModal, type ModalInstance } from "@lib/ui/modalFactory";
import type { NativeVoiceScreenSource } from "../../platform/contracts/nativeVoice";
import { voiceText as t } from "../../i18n/voice";
import { desktop } from "../../platform/desktop";
import { getEffectiveScreenShareFps, type StreamQuality } from "./screenShare";
import { mountSourceGrid } from "./screenShareSources";
import { SHARE_FPS_OPTIONS } from "@lib/voice/shareFps";
import { buildAudioNote, buildAudioSwitch } from "./screenSharePickerAudio";

export interface ScreenSharePick {
  /** The host source id, "portal" on Wayland, or "os" on the web path. */
  source: string;
  quality: StreamQuality;
  fps: number;
  /** Present only when the Share audio switch was offered: whether it was on. */
  audio?: boolean;
}

export interface ScreenSharePickerOptions {
  readonly desktopPicker?: boolean;
  readonly sourceGone?: boolean;
  readonly preview?: (sourceId: string) => Promise<string | null>;
  readonly defaultAudio?: boolean;
  /** Enumerated sources. Empty on Wayland, where the portal picks. */
  readonly sources: readonly NativeVoiceScreenSource[];
  /** True on Wayland: the portal owns the source choice and the consent. */
  readonly portal: boolean;
  /** True on the web path: the OS picker that opens next owns the source
   *  and the audio choice. */
  readonly osPicker?: boolean;
  /** True for Change source on a live share: its quality and audio stay as
   *  they are, so only the source is picked. */
  readonly sourceOnly?: boolean;
  /** True on Linux when the host can capture other applications' sound
   *  (`NativeVoiceScreenSources.audio`): the Audio option is a switch. */
  readonly audioAvailable?: boolean;
  readonly defaultQuality: StreamQuality;
  readonly defaultFps: number;
}

interface QualityOption {
  readonly value: StreamQuality;
  readonly label: string;
}

/** Resolve the source to share, or null when the user closed the dialog. On
 *  the Windows web path the dialog waits for the host to say whether it can
 *  capture one app's sound (a host that cannot say counts as no); everywhere
 *  else it opens at once. */
export function showScreenSharePicker(
  opts: ScreenSharePickerOptions,
): Promise<ScreenSharePick | null> {
  if (
    opts.osPicker !== true ||
    opts.sourceOnly === true ||
    !/\bWindows\b/.test(navigator.userAgent)
  ) {
    return openPicker(opts, false);
  }
  return desktop.appAudio.available().then((appAudio) => openPicker(opts, appAudio));
}

/** `appAudio`: offer the "Share the app's sound" switch (Windows web path). */
function openPicker(
  opts: ScreenSharePickerOptions,
  appAudio: boolean,
): Promise<ScreenSharePick | null> {
  return new Promise((resolve) => {
    let picked: ScreenSharePick | null = null;

    const qualityOptions: readonly QualityOption[] = [
      { value: "low", label: t("picker.quality.low") },
      { value: "medium", label: t("picker.quality.medium") },
      { value: "high", label: t("picker.quality.high") },
      { value: "source", label: t("picker.quality.source") },
    ];

    const content = createElement("div", {
      class: opts.desktopPicker ? "screen-share-picker ssp-desktop" : "screen-share-picker",
    });

    const header = createElement("div", { class: "modal-header" });
    header.appendChild(createElement("h3", { id: "screen-share-picker-title" }, t("picker.title")));
    content.appendChild(header);

    let selectedSource: string | null = null;
    let selectedQuality: StreamQuality = opts.defaultQuality;
    let selectedFps: number = opts.defaultFps;
    /** Re-applies the frame-rate gates; set once the Quality step is built. */
    let syncFpsGates: (() => void) | null = null;
    let selectedAudio = opts.defaultAudio ?? true;
    let disposeSources: (() => void) | undefined;
    /** Set once the footer is built; the source list is built first, so a
     *  source pre-selection before then is a safe no-op. */
    let goLive: HTMLButtonElement | null = null;

    /** Go Live stays disabled until a source is chosen. */
    function updateGoLive(): void {
      if (goLive !== null) goLive.disabled = selectedSource === null;
    }

    // ---- Source list (X11) or portal note (Wayland) ------------------------
    const body = createElement("div", { class: "modal-body" });
    if (opts.sourceGone)
      body.appendChild(
        createElement("p", { class: "ssp-portal", role: "alert" }, t("picker.sourceGone")),
      );

    if (opts.osPicker === true) {
      const windows = /\bWindows\b/.test(navigator.userAgent);
      body.appendChild(
        createElement(
          "p",
          { class: "ssp-portal" },
          t(windows ? "picker.windowsNote" : "picker.browserNote"),
        ),
      );
      selectedSource = "os";
    } else if (opts.portal) {
      body.appendChild(createElement("p", { class: "ssp-portal" }, t("picker.portalNote")));
      // The portal's dialog is the source choice, so a source id is fixed.
      selectedSource = "portal";
    } else {
      disposeSources = mountSourceGrid(body, opts, (id) => {
        selectedSource = id;
        syncFpsGates?.();
        updateGoLive();
      });
    }

    // ---- Options: audio note + quality -------------------------------------
    if (opts.sourceOnly !== true) appendOptions();
    function appendOptions(): void {
      const options = createElement("div", { class: "ssp-options" });
      if (appAudio)
        options.appendChild(
          buildAudioSwitch(
            (on) => {
              selectedAudio = on;
            },
            { label: t("picker.shareAppAudio"), hint: t("picker.shareAppAudioHint") },
          ),
        );
      if (opts.osPicker !== true && (!opts.desktopPicker || opts.audioAvailable))
        options.appendChild(
          opts.audioAvailable === true
            ? buildAudioSwitch(
                (on) => {
                  selectedAudio = on;
                },
                {
                  label: t("picker.shareAudio"),
                  // X11 knows which app owns a window; the portal does not say.
                  hint: t(opts.portal ? "picker.shareAudioHint" : "picker.shareAudioHintWindow"),
                },
                selectedAudio,
              )
            : buildAudioNote(),
        );
      options.appendChild(buildQualityOption());
      body.appendChild(options);
    }
    content.appendChild(body);

    function buildQualityOption(): HTMLElement {
      const wrap = createElement("div", { class: "ssp-opt" });
      wrap.appendChild(createElement("div", { class: "ssp-opt-label" }, t("picker.quality")));
      const row = createElement("div", { class: "ssp-opt-row" });

      const qualitySelect = createElement("select", {
        class: "ssp-select",
        "aria-label": t("picker.quality"),
      });
      for (const opt of qualityOptions) {
        qualitySelect.appendChild(createElement("option", { value: opt.value }, opt.label));
      }
      qualitySelect.value = selectedQuality;
      qualitySelect.addEventListener("change", () => {
        selectedQuality = qualitySelect.value as StreamQuality;
        setText(defaultFpsOption, defaultFpsLabel());
      });

      const fpsSelect = createElement("select", {
        class: "ssp-select",
        "aria-label": t("picker.frameRate"),
      });
      // 30 is the saved-prefs "default": each quality's own rate (5 for low, 30 otherwise).
      const defaultFpsLabel = (): string =>
        t("picker.fpsDefault", { fps: getEffectiveScreenShareFps(selectedQuality, 30) });
      const defaultFpsOption = createElement("option", { value: "30" }, defaultFpsLabel());
      fpsSelect.appendChild(defaultFpsOption);
      // The portal's PipeWire stream is negotiated at 60 fps at most, and the
      // native capturer cannot ask for more.
      const maxFps = opts.portal ? 60 : Infinity;
      const fpsOptions = new Map<number, HTMLOptionElement>();
      for (const fps of SHARE_FPS_OPTIONS) {
        const option = createElement("option", { value: String(fps) }, t("picker.fps", { fps }));
        fpsOptions.set(fps, option);
        fpsSelect.appendChild(option);
      }
      if (!SHARE_FPS_OPTIONS.includes(selectedFps)) selectedFps = 30;
      /** The rate the user asked for; a gate lowers selectedFps but keeps this,
       *  so picking a faster screen again restores it. */
      let requestedFps = selectedFps;
      /** The rate the chosen source's monitor cannot reach, or null. An unknown
       *  rate (a window, or XRandR unreadable) never gates. */
      const monitorHz = (): number | null => {
        const hz = opts.sources.find((s) => s.id === selectedSource)?.refreshHz;
        return hz !== undefined && hz !== null && hz > 0 ? hz : null;
      };
      // Greys out what the capture cannot deliver, showing 60 in place of a
      // requested rate that is unavailable on this source.
      syncFpsGates = (): void => {
        const hz = monitorHz();
        for (const [fps, option] of fpsOptions) {
          option.disabled = false;
          option.title = "";
          if (fps > maxFps) {
            option.disabled = true;
            option.title = t("picker.fpsWaylandLimit");
          } else if (fps === 120 && hz !== null && hz < 120) {
            option.disabled = true;
            option.title = t("picker.fpsMonitorLimit", { hz });
          }
        }
        selectedFps =
          fpsOptions.get(requestedFps)?.disabled === true ? Math.min(60, maxFps) : requestedFps;
        fpsSelect.value = String(selectedFps);
        syncFpsHint();
      };
      // Windows: what 120 fps needs, while it is chosen.
      const fps120Hint =
        opts.osPicker === true || opts.desktopPicker === true
          ? createElement(
              "div",
              { class: "ssp-hint", id: "ssp-fps120-hint", "data-testid": "ssp-fps120-hint" },
              t("picker.fps120Hint"),
            )
          : null;
      if (fps120Hint !== null) fpsSelect.setAttribute("aria-describedby", fps120Hint.id);
      const syncFpsHint = (): void => {
        if (fps120Hint !== null) fps120Hint.hidden = selectedFps !== 120;
      };
      syncFpsGates();
      fpsSelect.addEventListener("change", () => {
        selectedFps = Number(fpsSelect.value);
        requestedFps = selectedFps;
        syncFpsHint();
      });

      appendChildren(row, qualitySelect, fpsSelect);
      wrap.appendChild(row);
      wrap.appendChild(createElement("div", { class: "ssp-hint" }, t("picker.qualityHint")));
      if (fps120Hint !== null) wrap.appendChild(fps120Hint);
      return wrap;
    }

    // ---- Footer -------------------------------------------------------------
    const footer = createElement("div", { class: "modal-footer" });
    const cancel = createElement(
      "button",
      { class: "btn-modal-cancel", type: "button" },
      t("picker.cancel"),
    );
    goLive = createElement("button", {
      class: "btn-modal-save ssp-go",
      type: "button",
      "data-testid": "screen-share-go-live",
    });
    goLive.appendChild(createIcon("monitor", 16));
    goLive.appendChild(
      document.createTextNode(t(opts.sourceOnly ? "card.changeSource" : "picker.goLive")),
    );
    appendChildren(footer, cancel, goLive);
    content.appendChild(footer);
    updateGoLive();

    let modal: ModalInstance | null = null;
    const close = (): void => {
      modal?.close();
    };
    goLive.addEventListener("click", () => {
      if (selectedSource === null) return;
      picked = {
        source: selectedSource,
        quality: selectedQuality,
        fps: selectedFps,
        // Only when the switch was offered (a Change source offers none).
        ...((opts.audioAvailable === true && opts.sourceOnly !== true && opts.osPicker !== true) ||
        appAudio
          ? { audio: selectedAudio }
          : {}),
      };
      close();
    });
    cancel.addEventListener("click", close);

    modal = createModal({
      content,
      ariaLabelledBy: "screen-share-picker-title",
      overlayAttrs: { "data-testid": "screen-share-picker" },
      onClose: () => {
        disposeSources?.();
        resolve(picked);
      },
    });
    // The shared .modal is a fixed 440px; widen it so the source grid's
    // columns fit instead of scrolling sideways (same approach as the picker
    // this replaced).
    modal.modal.style.width = opts.desktopPicker ? "min(920px, 94vw)" : "min(720px, 92vw)";

    // Wayland has no source grid: focus the first interactive control.
    const firstInteractive = content.querySelector<HTMLElement>("button, select");
    firstInteractive?.focus();
  });
}
