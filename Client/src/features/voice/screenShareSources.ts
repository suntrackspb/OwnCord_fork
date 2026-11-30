import { createElement, appendChildren } from "../../lib/dom";
import { voiceText as t } from "../../i18n/voice";
import type { NativeVoiceScreenSource } from "../../platform/contracts/nativeVoice";
import type { ScreenSharePickerOptions } from "./ScreenSharePicker";
import { previewRefresher } from "./screenSharePreviews";

/** Source tabs, keyboard selection and local thumbnails for X11 and Windows. */
export function mountSourceGrid(
  body: HTMLElement,
  opts: ScreenSharePickerOptions,
  onSelect: (id: string | null) => void,
): () => void {
  let stopPreviews: (() => void) | undefined;
  const screens = opts.sources.filter((s) => s.kind === "screen");
  const windows = opts.sources.filter((s) => s.kind !== "screen");

  if (opts.sources.length === 0) {
    body.appendChild(createElement("p", { class: "ssp-empty" }, t("picker.none")));
  } else {
    const tablist = createElement("div", {
      class: "ssp-tabs",
      role: "tablist",
      "aria-label": t("picker.tabsLabel"),
    });
    const panel = createElement("div", {
      class: "ssp-sources",
      role: "radiogroup",
      "aria-label": t("picker.sourcesLabel"),
    });

    const refresh = opts.preview && previewRefresher(panel, opts.preview);
    stopPreviews = () => refresh?.([]);

    const tabs: Array<{
      id: "screens" | "windows";
      label: string;
      items: readonly NativeVoiceScreenSource[];
    }> = [
      {
        id: "screens",
        label: t("picker.screensTab", { count: screens.length }),
        items: screens,
      },
      {
        id: "windows",
        label: t("picker.appsTab", { count: windows.length }),
        items: windows,
      },
    ];
    if (opts.desktopPicker) tabs.reverse();
    let activeTab: "screens" | "windows" =
      tabs.find((tab) => tab.items.length > 0)?.id ?? "screens";

    const tabButtons = new Map<"screens" | "windows", HTMLButtonElement>();
    /** The source last chosen in each tab, restored when the tab is shown. */
    const tabSelection = new Map<"screens" | "windows", string>();

    function renderPanel(): void {
      while (panel.firstChild) panel.removeChild(panel.firstChild);
      const items = tabs.find((tab) => tab.id === activeTab)?.items ?? [];
      if (items.length === 0) {
        refresh?.([]);
        panel.appendChild(createElement("p", { class: "ssp-empty" }, t("picker.tabEmpty")));
        return;
      }
      const cards = items.map((source) => {
        const { card, thumb } = sourceCard(source);
        panel.appendChild(card);
        return { source, thumb };
      });
      refresh?.(cards);
    }

    function selectSource(id: string): void {
      onSelect(id);
      tabSelection.set(activeTab, id);
      for (const card of panel.querySelectorAll<HTMLButtonElement>(".ssp-source")) {
        const on = card.dataset["sourceId"] === id;
        card.setAttribute("aria-checked", String(on));
        card.tabIndex = on ? 0 : -1;
      }
    }

    function sourceCard(source: NativeVoiceScreenSource) {
      const card = createElement("button", {
        class: "ssp-source",
        type: "button",
        role: "radio",
        "aria-checked": "false",
        tabindex: "-1",
        "data-source-id": source.id,
      });
      const kind = source.kind === "screen" ? t("picker.screen") : t("picker.window");
      card.setAttribute("aria-label", t("picker.shareLabel", { name: `${kind}: ${source.title}` }));

      const thumb = createElement("span", { class: "ssp-thumb" });
      if (source.thumbnail !== null) {
        thumb.appendChild(createElement("img", { src: source.thumbnail, alt: "" }));
      } else {
        const label = opts.preview ? t("picker.loadingPreview") : t("picker.noPreview");
        thumb.appendChild(createElement("span", { class: "ssp-nothumb" }, label));
      }

      const title = createElement("span", { class: "ssp-title" }, source.title);
      const sub = createElement("span", { class: "ssp-sub" }, kind);
      appendChildren(card, thumb, title, sub);

      card.addEventListener("click", () => selectSource(source.id));
      return { card, thumb };
    }

    function setActiveTab(id: "screens" | "windows", focus: boolean): void {
      activeTab = id;
      for (const [tabId, btn] of tabButtons) {
        const on = tabId === id;
        btn.setAttribute("aria-selected", String(on));
        btn.tabIndex = on ? 0 : -1;
      }
      renderPanel();
      // Restore this tab's last choice (else its first card), so Go Live
      // shares what the user sees and the radiogroup keeps a roving tab stop.
      const cards = [...panel.querySelectorAll<HTMLButtonElement>(".ssp-source")];
      const remembered = tabSelection.get(id);
      const shown = cards.find((c) => c.dataset["sourceId"] === remembered) ?? cards[0];
      if (opts.sourceGone && remembered === undefined && shown) {
        shown.tabIndex = 0;
        onSelect(null);
      } else if (shown?.dataset["sourceId"] !== undefined) {
        selectSource(shown.dataset["sourceId"]);
      } else {
        onSelect(null);
      }
      if (focus) tabButtons.get(id)?.focus();
    }

    for (const tab of tabs) {
      const btn = createElement("button", {
        class: "ssp-tab",
        type: "button",
        role: "tab",
        "aria-selected": "false",
        tabindex: "-1",
        id: `screen-share-tab-${tab.id}`,
      });
      btn.appendChild(document.createTextNode(tab.label));
      btn.addEventListener("click", () => setActiveTab(tab.id, false));
      tabButtons.set(tab.id, btn);
      tablist.appendChild(btn);
    }

    tablist.addEventListener("keydown", (e: KeyboardEvent) => {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      e.preventDefault();
      const next: "screens" | "windows" = activeTab === "screens" ? "windows" : "screens";
      setActiveTab(next, true);
    });

    panel.addEventListener("keydown", (e: KeyboardEvent) => {
      // i18n-exempt: KeyboardEvent.key values, wire identifiers, never displayed
      const keys = ["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp", "Home", "End"];
      if (!keys.includes(e.key)) return;
      const cards = [...panel.querySelectorAll<HTMLButtonElement>(".ssp-source")];
      if (cards.length === 0) return;
      e.preventDefault();
      const current = cards.findIndex((c) => c.getAttribute("aria-checked") === "true");
      let next: number;
      if (e.key === "Home") next = 0;
      else if (e.key === "End") next = cards.length - 1;
      else if (e.key === "ArrowRight" || e.key === "ArrowDown") next = (current + 1) % cards.length;
      else next = (current - 1 + cards.length) % cards.length;
      cards[next]!.click();
      cards[next]!.focus();
    });

    body.appendChild(tablist);
    body.appendChild(panel);

    setActiveTab(activeTab, false);
  }
  return () => stopPreviews?.();
}
