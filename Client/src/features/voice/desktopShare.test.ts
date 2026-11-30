import { describe, expect, it, vi } from "vitest";
import type { ScreenSourcePicker } from "./native/screenPickerSlot";

const host = vi.hoisted(() => ({ list: vi.fn(), open: vi.fn() }));
vi.mock("../../platform/desktop", () => ({ desktop: { listShareSources: host.list } }));
import { pickDesktopShare } from "./desktopShare";

function listing(id: string) {
  return {
    sources: [{ id, kind: "window", title: "Editor", thumbnail: null }],
    audio: true,
    close: vi.fn(),
    preview: vi.fn(),
    open: host.open,
  };
}

describe("Windows source and settings picker", () => {
  it("releases previews on cancel without starting capture", async () => {
    const list = listing("0");
    host.list.mockResolvedValueOnce(list);
    const picker: ScreenSourcePicker = vi.fn().mockResolvedValue(null);
    expect(await pickDesktopShare(picker, "high", 30, false, () => false)).toBeNull();
    expect(host.open).not.toHaveBeenCalled();
    expect(list.close).toHaveBeenCalledOnce();
  });

  it("requires a fresh choice when the selected window disappears", async () => {
    const first = listing("0");
    const next = listing("1");
    host.list.mockResolvedValueOnce(first).mockResolvedValueOnce(next);
    host.open.mockRejectedValueOnce(new DOMException("", "NotFoundError"));
    const picker = vi
      .fn<ScreenSourcePicker>()
      .mockResolvedValueOnce({ source: "0", quality: "medium", fps: 60, audio: false })
      .mockResolvedValueOnce(null);
    expect(await pickDesktopShare(picker, "high", 30, false, () => false)).toBeNull();
    expect(host.open).toHaveBeenCalledTimes(1);
    expect(picker.mock.calls[1]?.[0]).toMatchObject({
      sources: next.sources,
      sourceGone: true,
      defaultQuality: "medium",
      defaultFps: 60,
      defaultAudio: false,
    });
    expect(first.close).toHaveBeenCalledOnce();
    expect(next.close).toHaveBeenCalledOnce();
  });
});
