/**
 * The voice widget's stream card while you share your screen: what
 * is going out, Change source, Quality and Stop. Loaded on the first share.
 * Change source is offered wherever the share can change without stopping;
 * Quality only on the web path (the Linux native capture picks its quality in
 * its own dialog).
 */

import { createElement, appendChildren, setText } from "@lib/dom";
import { createIcon } from "@lib/icons";
import { isImeCommit } from "@lib/text/ime";
import {
  canChangeScreenshareSource,
  changeScreenshareSource,
  getLocalScreenshareStream,
  getScreenshareQuality,
  setScreenshareQuality,
  type StreamQuality,
} from "../livekitSession";
import { voiceText as t } from "../../../i18n/voice";
import { desktopShareSource } from "../../../lib/voice/desktopShareSource";

const QUALITIES: readonly StreamQuality[] = ["low", "medium", "high", "source"];

/** Chromium labels a capture by its id ("screen:0:0", "window:42:0", a tab's
 *  web-contents URL); only a label that is not one names the source. */
const ID_LABEL = /^(screen|window|web-contents-media-stream):/;

/** What is going out: the kind of source, and its name when the capture
 *  carries one. */
export function shareSourceName(track: MediaStreamTrack | undefined): string {
  const selected = track && desktopShareSource(track);
  const surface = selected?.kind ?? track?.getSettings?.()?.displaySurface;
  const kind =
    surface === "window"
      ? t("tile.sharingWindow")
      : surface === "browser"
        ? t("tile.sharingTab")
        : t("tile.sharingScreen");
  const label = selected?.title ?? track?.label ?? "";
  return label === "" || ID_LABEL.test(label) ? kind : t("card.sourceNamed", { kind, name: label });
}

export interface StreamCard {
  readonly el: HTMLElement;
  /** Redraw from the live share (its source or quality changed). */
  update(): void;
}

export function createStreamCard(onStop: () => void, signal: AbortSignal): StreamCard {
  const el = createElement("div", {
    class: "vw-stream-card",
    role: "group",
    "aria-label": t("card.label"),
    "data-testid": "vw-stream-card",
  });
  const name = createElement("div", { class: "vw-stream-name" });
  const settingsLabel = t("card.settings");
  const settings = createElement("button", {
    type: "button",
    class: "vw-stream-settings",
    "aria-label": settingsLabel,
    "aria-expanded": "false",
    title: settingsLabel,
  });
  settings.appendChild(createIcon("chevron-down", 16));
  const actions = createElement("div", {});
  const change = createElement(
    "button",
    { type: "button", "data-testid": "vw-stream-change" },
    t("card.changeSource"),
  );
  const quality = createElement("select", {
    "aria-label": t("picker.quality"),
    "data-testid": "vw-stream-quality",
  });
  for (const q of QUALITIES) {
    // i18n-exempt: catalog key assembled from the StreamQuality value
    quality.appendChild(createElement("option", { value: q }, t(`picker.quality.${q}`)));
  }
  const stop = createElement("button", {
    type: "button",
    class: "vw-stream-stop",
    "aria-label": t("widget.control.shareStop"),
    title: t("widget.control.shareStop"),
    "data-testid": "vw-stream-stop",
  });
  stop.append(
    createElement("span", {}, t("widget.control.shareStop")),
    createIcon("monitor-off", 16),
  );
  appendChildren(actions, change, quality, stop);
  appendChildren(el, name, settings, actions);

  function setExpanded(open: boolean): void {
    settings.setAttribute("aria-expanded", String(open));
    el.classList.toggle("vw-stream-card--expanded", open);
  }
  settings.addEventListener(
    "click",
    () => {
      setExpanded(settings.getAttribute("aria-expanded") !== "true");
    },
    { signal },
  );
  el.addEventListener(
    "keydown",
    (event) => {
      if (
        event.key !== "Escape" ||
        isImeCommit(event) ||
        settings.getAttribute("aria-expanded") !== "true"
      )
        return;
      event.stopPropagation();
      setExpanded(false);
      settings.focus();
    },
    { signal },
  );

  function update(): void {
    const label = shareSourceName(getLocalScreenshareStream()?.getVideoTracks()[0]);
    setText(name, label);
    name.title = label;
    const current = getScreenshareQuality();
    change.hidden = !canChangeScreenshareSource();
    quality.hidden = current === null;
    settings.hidden = change.hidden && quality.hidden;
    if (current !== null) quality.value = current;
  }

  change.addEventListener(
    "click",
    () => {
      change.disabled = true;
      void changeScreenshareSource().finally(() => {
        change.disabled = false;
      });
    },
    { signal },
  );
  quality.addEventListener(
    "change",
    () => {
      quality.disabled = true;
      void setScreenshareQuality(quality.value as StreamQuality).finally(() => {
        quality.disabled = false;
        // A refused change puts the live quality back.
        update();
      });
    },
    { signal },
  );
  stop.addEventListener("click", onStop, { signal });

  update();
  return { el, update };
}
