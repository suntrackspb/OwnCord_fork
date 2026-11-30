/// <reference path="../../src/vite-env.d.ts" />
import { expect, test } from "./fixtures";
import { findUnnamedControls, focusIndicator } from "./support/accessibility";

for (const platform of ["Windows", "macOS"] as const)
  test(`one ${platform} dialog selects the source, quality, frame rate and audio`, async ({
    page,
    baseURL,
  }) => {
    test.skip(
      baseURL?.endsWith(":4173") === true,
      "The component fixture imports Vite source modules",
    );
    // The production picker and track bridges run in Chromium. The native IPC
    // fixture supplies the pixels and PCM that each OS would return.
    await page.setViewportSize({ width: 940, height: 500 });
    await page.route("**/picker-fixture", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: '<meta charset="utf-8"><link rel="stylesheet" href="/src/styles/tokens.css"><link rel="stylesheet" href="/src/styles/base.css"><link rel="stylesheet" href="/src/styles/login.css"><link rel="stylesheet" href="/src/styles/app.css"><video autoplay muted></video>',
      }),
    );
    await page.addInitScript(() => Object.assign(window, { __OWNCORD_WEB__: false }));
    await page.goto("/picker-fixture");
    await page.evaluate(async (mac) => {
      const picture = document.createElement("canvas");
      picture.width = 64;
      picture.height = 36;
      const blob = await new Promise<Blob | null>((resolve) =>
        picture.toBlob(resolve, "image/jpeg"),
      );
      const jpeg = new Uint8Array(await blob!.arrayBuffer());
      const previewFrames = new Map<number, number>();
      const invoke = async (cmd: string, args: Record<string, number>) => {
        if (cmd === "desktop_screen_list")
          return {
            rid: 1,
            format: mac ? "jpeg-pcm" : undefined,
            audio: true,
            sources: [
              "Display",
              "Editor",
              "Terminal",
              ...Array.from({ length: 10 }, (_, i) => `App ${i}`),
            ].map((title, index) => ({
              id: String(index),
              kind: index === 0 ? "screen" : "window",
              title,
              audioLabel: "",
              thumbnail: null,
            })),
          };
        if (cmd === "desktop_screen_preview") {
          const id = args.index!;
          const count = (previewFrames.get(id) ?? 0) + 1;
          previewFrames.set(id, count);
          document.body.setAttribute(`data-preview-${id}`, String(count));
          if (count === 1) return null;
          const canvas = document.createElement("canvas");
          canvas.width = canvas.height = 4;
          const ctx = canvas.getContext("2d")!;
          ctx.fillStyle = count % 2 ? "blue" : "red";
          ctx.fillRect(0, 0, 4, 4);
          return canvas.toDataURL();
        }
        if (cmd === "desktop_screen_open") {
          document.body.dataset["chosen"] = String(args.index);
          return 2;
        }
        if (cmd === "desktop_screen_frame") {
          document.body.dataset["fps"] = String(args.fps);
          await new Promise((resolve) => setTimeout(resolve, 16));
          if (mac) {
            const packet = new Uint8Array(4 + jpeg.length + 3840);
            new DataView(packet.buffer).setUint32(0, jpeg.length, true);
            packet.set(jpeg, 4);
            return packet.buffer;
          }
          const bytes = new Uint8Array(8 + 64 * 36 * 4);
          new DataView(bytes.buffer).setUint32(0, 64, true);
          new DataView(bytes.buffer).setUint32(4, 36, true);
          bytes.fill(255, 8);
          return bytes.buffer;
        }
        if (cmd === "plugin:resources|close") {
          document.body.dataset["released" + String(args.rid)] = "yes";
          return;
        }
        throw new Error(cmd);
      };
      Object.defineProperty(window, "__TAURI_INTERNALS__", { value: { invoke } });
    }, platform === "macOS");
    const finished = page.evaluate(async () => {
      const pickerPath = "/src/features/voice/ScreenSharePicker.ts";
      const capturePath = "/src/features/voice/desktopShare.ts";
      const picker: typeof import("../../src/features/voice/ScreenSharePicker") = await import(
        pickerPath
      );
      const capture: typeof import("../../src/features/voice/desktopShare") = await import(
        capturePath
      );
      const pick = await capture.pickDesktopShare(
        picker.showScreenSharePicker,
        "high",
        30,
        false,
        () => false,
      );
      if (!pick) throw new Error("Picker dismissed");
      const video = document.querySelector("video")!;
      video.srcObject = new MediaStream([pick.track.mediaStreamTrack]);
      try {
        await video.play();
        await new Promise((resolve) => video.requestVideoFrameCallback(resolve));
        return {
          quality: pick.quality,
          fps: pick.fps,
          audio: pick.appAudioOn,
          audioTrack: pick.audioTrack?.kind ?? null,
          width: video.videoWidth,
        };
      } finally {
        pick.track.stop();
      }
    });
    const modal = page.getByRole("dialog");
    await expect(modal.getByRole("button", { name: "Go Live" })).toBeInViewport();
    await expect(modal.getByRole("combobox", { name: "Stream quality" })).toBeInViewport();
    await expect(modal.getByRole("tab", { name: /Applications/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(await findUnnamedControls(modal)).toEqual([]);
    await page.keyboard.press("Tab");
    const editor = modal.getByRole("radio", { name: /Editor/ });
    const thumb = editor.locator("img");
    await expect(thumb).toBeVisible();
    const firstFrame = await thumb.getAttribute("src");
    await expect.poll(() => thumb.getAttribute("src")).not.toBe(firstFrame);
    const lastApp = modal.getByRole("radio", { name: /App 9/ });
    await expect(lastApp).not.toBeInViewport();
    await expect(page.locator("body")).not.toHaveAttribute("data-preview-12");
    await lastApp.scrollIntoViewIfNeeded();
    await expect(lastApp.locator("img")).toBeVisible();
    await editor.focus();
    expect((await focusIndicator(page)).problems).toEqual([]);
    await page.keyboard.press("ArrowRight");
    await expect(modal.getByRole("radio", { name: /Terminal/ })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    await modal.getByRole("combobox", { name: "Stream quality" }).selectOption("medium");
    await modal.getByRole("combobox", { name: "Frame rate" }).selectOption("60");
    if (platform === "Windows") await modal.getByRole("switch").click();
    await expect(page.locator("body")).not.toHaveAttribute("data-chosen");
    await modal.getByRole("button", { name: "Go Live" }).click();
    expect(await finished).toEqual({
      quality: "medium",
      fps: 60,
      audio: platform === "macOS",
      audioTrack: platform === "macOS" ? "audio" : null,
      width: 64,
    });
    await expect(page.locator("body")).toHaveAttribute("data-chosen", "2");
    await expect(page.locator("body")).toHaveAttribute("data-fps", "60");
    await expect(page.locator("body")).toHaveAttribute("data-released2", "yes");
  });
