import { createElement } from "../../lib/dom";
import { voiceText as t } from "../../i18n/voice";
import type { NativeVoiceScreenSource } from "../../platform/contracts/nativeVoice";

interface PreviewCard {
  source: NativeVoiceScreenSource;
  thumb: HTMLElement;
}

function visible(thumb: HTMLElement, panel: HTMLElement): boolean {
  if (document.hidden) return false;
  const grid = panel.getBoundingClientRect();
  const box = thumb.getBoundingClientRect();
  return box.bottom > Math.max(grid.top, 0) && box.top < Math.min(grid.bottom, window.innerHeight);
}

function showFrame({ source, thumb }: PreviewCard, frame: string | null): void {
  if (frame === null) {
    if (source.thumbnail === null && thumb.firstElementChild)
      thumb.firstElementChild.textContent = t("picker.noPreview");
    return;
  }
  if (source.thumbnail === frame) return;
  source.thumbnail = frame;
  const img = thumb.firstElementChild;
  if (img instanceof HTMLImageElement) img.src = frame;
  else thumb.replaceChildren(createElement("img", { src: frame, alt: "" }));
}

/** One native snapshot at a time, including across tab switches. Replacing
 * the card list invalidates a pending result. An empty list stops the timer. */
export function previewRefresher(
  panel: HTMLElement,
  preview: (id: string) => Promise<string | null>,
) {
  let cards: PreviewCard[] = [];
  let busy = false;
  let timer: number | undefined;

  function schedule(delay: number): void {
    if (cards.length > 0) timer = window.setTimeout(() => void refresh(), delay);
  }

  async function refresh(): Promise<void> {
    busy = true;
    const current = cards;
    try {
      for (const card of current) {
        if (!visible(card.thumb, panel)) continue;
        // oxlint-disable-next-line no-await-in-loop -- serialize GPU work and IPC
        const frame = await preview(card.source.id).catch(() => null);
        if (cards !== current) break;
        if (visible(card.thumb, panel)) showFrame(card, frame);
      }
    } finally {
      busy = false;
      schedule(cards === current ? 1000 : 0);
    }
  }

  return (next: PreviewCard[]): void => {
    window.clearTimeout(timer);
    cards = next;
    if (!busy) schedule(0);
  };
}
