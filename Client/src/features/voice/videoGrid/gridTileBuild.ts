/**
 * The video grid's tile construction, split from gridStreams.ts: the tile's
 * elements, controls, zoom, keys, and menu. One factory
 * per grid, sharing the grid's state and api.
 */
import { createElement, appendChildren, setOwnedTimeout } from "@lib/dom";
import { Disposable } from "@lib/disposable";
import { openMenuOnKeyboard } from "@lib/ui/contextMenu";
import { syncVideoSurface } from "@lib/voice/videoSurface";
import { bindVideoZoom } from "@lib/ui/zoomPan";
import { isPhoneLayout } from "@lib/ui/bottomSheet";
import { voiceText } from "../../../i18n/voice";
import { isAndroidApp } from "@lib/hostOs";
import type { ShareSenderSample } from "../shareSenderStats";
import {
  STATS_POLL_MS,
  log,
  tileButton,
  type CellEntry,
  buildVolumeControls,
  isFullscreenKey,
  isSelfCamera,
} from "./gridShared";
import type { GridState, GridApi } from "./gridState";
import type { TileConfig } from "./VideoGrid";
import type { GridMenus } from "./gridMenus";
import { buildTileLabel, buildTileVideo, buildViewersBadge } from "./tileParts";

export function createGridTileBuild(st: GridState, api: GridApi, menus: GridMenus) {
  const { selfMenuOptions, tileMenuOptions } = menus;

  function bindShareDetails(entry: CellEntry, live: HTMLElement, select: HTMLElement): void {
    const { signal } = entry.listeners;
    const render = (sample: ShareSenderSample | null, measured: boolean): void => {
      const stream = entry.video.srcObject as MediaStream | null;
      const height = stream?.getVideoTracks()[0]?.getSettings?.().height;
      const details: string[] = [];
      if (height !== undefined) {
        details.push(
          sample?.sentFps === undefined
            ? voiceText("tile.qualityHeight", { height: String(height) })
            : voiceText("tile.shareQuality", {
                height: String(height),
                fps: String(Math.round(sample.sentFps)),
              }),
        );
      }
      details.push(
        entry.config?.hasAudio ? voiceText("tile.withAudio") : voiceText("tile.noAudio"),
      );
      const quality = details.join(" · ");
      const sender = measured ? st.infoModule?.senderText(sample) : "";
      const layers = measured ? st.infoModule?.layersText(sample) : "";
      live.title = [quality, sender, layers].filter(Boolean).join("\n");
      select.setAttribute("aria-description", live.title);
    };
    const pollSender = async (): Promise<void> => {
      let sample: ShareSenderSample | null = null;
      try {
        sample = (await st.callbacks.getLocalShareStats?.()) ?? null;
        st.infoModule ??= await import("./streamInfo");
      } catch (err) {
        log.debug("Local share stats unavailable", { err });
      }
      if (signal.aborted) return;
      render(sample, true);
      setOwnedTimeout(signal, () => void pollSender(), STATS_POLL_MS);
    };
    render(null, false);
    setOwnedTimeout(signal, () => void pollSender(), STATS_POLL_MS);
  }

  /** Filled by the stats poll while you watch this screen share. */
  function buildStatsChip(userId: number): HTMLElement {
    const chip = createElement("button", {
      type: "button",
      class: "video-quality",
      "aria-expanded": "false",
      "data-tile-control": "stats",
    });
    chip.hidden = true;
    chip.addEventListener("click", (e) => {
      e.stopPropagation();
      api.toggleStats(userId, chip);
    });
    return chip;
  }

  function buildTileNav(
    userId: number,
    config: TileConfig | undefined,
  ): { nav: HTMLElement; back: HTMLElement } {
    const nav = createElement("div", { class: "video-tile-nav" });
    const back = tileButton(voiceText("tile.backToGrid"), "layout-grid", "grid", () =>
      api.setFocusedTile(null),
    );
    back.hidden = true;
    nav.appendChild(back);
    const ownShare = config?.isSelf === true && config.isScreenshare;
    if (ownShare) {
      nav.prepend(
        tileButton(voiceText("tile.hidePreview"), "eye-off", "hide-preview", () =>
          api.setStopped(userId, true),
        ),
        tileButton(voiceText("tile.stopSharing"), "monitor-off", "stop-sharing", () =>
          st.callbacks.onStopSharing?.(),
        ),
      );
    } else if (!isAndroidApp()) {
      const pip = tileButton(voiceText("tile.popOut"), "picture-in-picture-2", "pip", () =>
        api.togglePopout(userId),
      );
      pip.setAttribute("aria-pressed", "false");
      nav.appendChild(pip);
    }
    const fullscreen = tileButton(voiceText("tile.fullscreen"), "maximize", "fullscreen", () =>
      api.toggleFullscreen(userId),
    );
    nav.appendChild(fullscreen);
    return { nav, back };
  }

  /** A click anywhere on another tile while one is focused (not on one of its
   *  controls) focuses it instead, as the tile button does. On a phone a tap on the
   *  focused tile itself gives the focus back (a tile is focused by a tap on
   *  it, so it is unfocused the same way); an open tile menu or a pinch-zoomed
   *  picture takes the tap for itself. */
  function onTileClick(e: MouseEvent, userId: number, cell: HTMLElement): void {
    if ((e.target as Element).closest("button, input, .context-menu") !== null) return;
    if (st.focusedTileId !== null && st.focusedTileId !== userId) {
      api.setFocusedTile(userId);
      return;
    }
    if (st.focusedTileId !== userId || !isPhoneLayout()) return;
    if (api.isFullscreen(userId) || cell.classList.contains("video-zoomed")) return;
    if (api.doc().querySelector(".video-tile-menu") !== null) return;
    api.setFocusedTile(null);
  }

  /** F toggles full screen from anywhere in the tile (not while typing), a
   *  double-click too. The theatre fallback's own keys are on the document
   *  (onTheatreKey). */
  function bindFullscreenKeys(cell: HTMLElement, userId: number, signal: AbortSignal): void {
    cell.addEventListener(
      "keydown",
      (e) => {
        if (isFullscreenKey(e)) {
          e.preventDefault();
          api.toggleFullscreen(userId);
        }
      },
      { signal },
    );
    cell.addEventListener(
      "dblclick",
      (e) => {
        const skip = "button:not(.video-cell-select), input, .context-menu";
        if ((e.target as Element).closest(skip) !== null) return;
        api.toggleFullscreen(userId);
      },
      { signal },
    );
  }

  /** Remote tiles: volume, Stop watching and the tile menu. */
  function addRemoteControls(
    userId: number,
    entry: CellEntry,
    config: TileConfig,
    nav: HTMLElement,
    back: HTMLElement,
  ): void {
    const volume = buildVolumeControls(config);
    entry.applyVolume = volume.apply;
    entry.rewireVolume = volume.rewire;
    entry.volumeOverlay = volume.overlay;
    entry.el.appendChild(volume.overlay);
    nav.insertBefore(
      tileButton(voiceText("tile.stopWatching"), "eye-off", "stop", () =>
        api.setWatching(userId, false),
      ),
      back,
    );
    st.resizeObserver?.observe(entry.el);
  }

  /** Loaded on first use: the menu opens only on a right-click or Shift+F10,
   *  so it stays out of the eager bundle. */
  function bindTileMenu(userId: number, entry: CellEntry, config: TileConfig): void {
    const cell = entry.el;
    const openMenu = (x: number, y: number): void =>
      void import("./tileMenu").then((tileMenus) => {
        if (entry.listeners.signal.aborted || st.root?.contains(cell) !== true) return;
        if (config.isSelf) tileMenus.showSelfTileMenu(selfMenuOptions(x, y, userId, entry));
        else tileMenus.showTileMenu(tileMenuOptions(x, y, userId, entry, config));
      });
    cell.addEventListener(
      "contextmenu",
      (e) => {
        e.preventDefault();
        openMenu(e.clientX, e.clientY);
      },
      { signal: entry.listeners.signal },
    );
    openMenuOnKeyboard(cell, openMenu, entry.listeners.signal);
  }

  function buildTile(
    userId: number,
    stream: MediaStream | null,
    config: TileConfig | undefined,
  ): CellEntry {
    const video = buildTileVideo(userId, stream);
    const cell = createElement("div", {
      class: isSelfCamera(config) ? "video-cell video-cell--self" : "video-cell",
      "data-user-id": String(userId),
      "data-stream-type": config?.isScreenshare ? "screenshare" : "camera",
    });

    // The whole tile is one real button (click, Enter, Space) that opens it
    // in focus; the tile's own controls sit above it, never inside it.
    const select = createElement("button", {
      type: "button",
      class: "video-cell-select",
      "data-tile-control": "select",
    });
    select.addEventListener("click", () => api.setFocusedTile(userId));

    const label = buildTileLabel(config);
    const viewers = config?.isScreenshare === true ? buildViewersBadge() : null;
    if (config !== undefined && !config.isSelf && config.isScreenshare) {
      label.appendChild(buildStatsChip(userId));
    }
    const { nav, back } = buildTileNav(userId, config);

    appendChildren(cell, video, select, label, nav, api.buildTileArrange(userId));
    syncVideoSurface(video);
    if (viewers !== null) cell.appendChild(viewers);
    cell.addEventListener("click", (e) => onTileClick(e, userId, cell));

    const entry: CellEntry = { el: cell, video, config, listeners: new Disposable(), name: "" };
    equipTile(userId, entry, nav, back);
    const live = label.querySelector<HTMLElement>(".video-live");
    if (config?.isSelf === true && live !== null) bindShareDetails(entry, live, select);
    return entry;
  }

  /** The tile's zoom, keys, remote controls and menu. */
  function equipTile(userId: number, entry: CellEntry, nav: HTMLElement, back: HTMLElement): void {
    const { el: cell, config } = entry;
    entry.zoom = bindVideoZoom(cell, entry.listeners.signal);
    bindFullscreenKeys(cell, userId, entry.listeners.signal);
    api.watchTileShape(entry);
    if (config !== undefined && !config.isSelf) addRemoteControls(userId, entry, config, nav, back);
    // Your own screen share has no menu.
    if (config !== undefined && (!config.isSelf || !config.isScreenshare)) {
      bindTileMenu(userId, entry, config);
    }
  }

  return { buildTile };
}
