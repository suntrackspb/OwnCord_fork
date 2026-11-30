import { createElement } from "@lib/dom";
import { createIcon, type IconName } from "@lib/icons";
import { canPublishScreen } from "@lib/hostOs";
import { createLogger } from "@lib/logger";
import { isImeCommit } from "../../../lib/text/ime";
import { voiceText as t } from "../../../i18n/voice";
import { createMusicButton } from "../musicControl";

const log = createLogger("voiceWidget");

interface MediaActions {
  onCameraToggle(): void;
  onScreenshareToggle(): void;
  onDisconnect(): void;
}

export function createVoiceWidgetControls(actions: MediaActions, signal: AbortSignal) {
  function button(label: string, icon: IconName, onClick: () => void, className = "") {
    const el = createElement("button", { type: "button", class: className, "aria-label": label });
    el.appendChild(createIcon(icon, 18));
    el.addEventListener("click", onClick, { signal });
    return el;
  }

  const controls = createElement("div", { class: "vw-controls" });
  const camera = button(t("widget.control.camera"), "camera", actions.onCameraToggle);
  const cameraLabel = t("call.chooseCamera");
  const picker = button(
    cameraLabel,
    "chevron-up",
    () => {
      void import("../cameraMenu")
        .then(({ showCameraMenu }) => showCameraMenu(picker, signal))
        .catch((err: unknown) => log.warn("Camera menu failed to open", err));
    },
    "vw-camera-picker",
  );
  picker.title = cameraLabel;
  picker.setAttribute("aria-haspopup", "menu");
  const share = button(
    t("widget.control.screenshare"),
    "monitor",
    actions.onScreenshareToggle,
    "vw-share-btn",
  );
  const music = createMusicButton(signal);
  const disconnect = button(
    t("widget.control.disconnect"),
    "phone",
    actions.onDisconnect,
    "disconnect",
  );
  controls.append(camera);
  if (canPublishScreen()) controls.append(share);
  controls.append(music, disconnect);
  return { controls, camera, picker, share, music, disconnect };
}

interface SidebarLayout {
  readonly widget: HTMLElement;
  readonly header: HTMLElement;
  readonly headerMain: HTMLElement;
  readonly headerSub: HTMLElement;
  readonly timer: HTMLElement;
  readonly noise: HTMLElement;
  readonly badge: HTMLElement;
  readonly ping: HTMLButtonElement;
  readonly stats: HTMLElement;
  readonly closeStats: () => void;
  readonly actions: ReturnType<typeof createVoiceWidgetControls>;
  readonly streamCard: () => HTMLElement | undefined;
}

export function placeStreamCard(
  card: HTMLElement,
  widget: HTMLElement,
  controls: HTMLElement,
): void {
  if (widget.closest(".deck-sidebar-status") !== null) widget.prepend(card);
  else widget.insertBefore(card, controls);
}

export function mountSidebarVoiceLayout(layout: SidebarLayout, signal: AbortSignal): void {
  const {
    widget,
    header,
    headerMain,
    headerSub,
    timer,
    noise,
    badge,
    ping,
    stats,
    closeStats,
    actions,
    streamCard,
  } = layout;
  const { controls, camera, picker, disconnect } = actions;
  const callInfo = createElement("div");
  const syncLayout = (): void => {
    const sidebar = widget.closest(".deck-sidebar-status") !== null;
    const disconnectParent = sidebar ? header : controls;
    if (disconnect.parentElement === disconnectParent) return;
    const focused = widget.ownerDocument.activeElement;
    closeStats();
    badge.querySelector("span")?.classList.toggle("sr-only", sidebar);
    if (sidebar) {
      callInfo.append(headerMain, headerSub);
      headerMain.append(badge);
      header.append(ping, callInfo, noise, disconnect);
      stats.append(timer);
      camera.after(picker);
    } else {
      headerMain.append(timer);
      headerSub.append(badge, ping, noise);
      controls.append(disconnect);
      header.replaceChildren(headerMain, headerSub);
      picker.remove();
    }
    const card = streamCard();
    if (card !== undefined) placeStreamCard(card, widget, controls);
    if (focused instanceof HTMLElement && widget.contains(focused)) focused.focus();
  };
  syncLayout();
  window.addEventListener("resize", syncLayout, { signal });
  const popupOpen = (): boolean =>
    ping.parentElement === header && stats.classList.contains("visible");
  document.addEventListener(
    "pointerdown",
    (event) => {
      if (!popupOpen()) return;
      const path = event.composedPath();
      if (!path.includes(ping) && !path.includes(stats)) closeStats();
    },
    { signal },
  );
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "Escape" && !isImeCommit(event) && popupOpen()) {
        closeStats();
        ping.focus();
      }
    },
    { signal },
  );
}
