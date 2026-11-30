/**
 * E2E tests for voice channels and voice widget.
 * ChannelSidebar renders voice channels as .channel-item with 🔊 icon.
 * VoiceWidget shows connected users when in a voice channel.
 */
import { test, expect } from "./fixtures";
import {
  mockTauriFullSessionWithVoice,
  navigateToMainPage,
  joinVoiceChannelByName,
  expectUserBarToggle,
} from "./helpers";
import { CALL_GRID_HOST, mountCallGrid } from "./support/callGrid";
import { findUnnamedControls, keyboardReachable } from "./support/accessibility";

test.describe("Desktop Command Deck call view", () => {
  test.use({ screenLayout: "deck", viewport: { width: 1280, height: 500 } });

  test("collapsing participants gives two screen shares more room", async ({ page }) => {
    await mockTauriFullSessionWithVoice(page);
    await page.goto("/");
    await navigateToMainPage(page);
    await joinVoiceChannelByName(page);
    await expect(page.locator(".unified-sidebar .voice-widget")).toBeVisible();
    const mounted = await mountCallGrid(
      page,
      [
        { id: 42, name: "First share", screenshare: true },
        { id: 43, name: "Second share", screenshare: true },
      ],
      true,
    );
    test.skip(!mounted, "The synthetic media fixture needs the Vite module graph");
    const grid = page.locator(CALL_GRID_HOST);
    const switcher = grid.getByTestId("call-participants-toggle");
    const strip = grid.locator(".video-people-strip");
    const tile = grid.locator(".video-cell").first();
    await expect(grid.locator(".video-grid__controls")).toBeHidden();
    await expect(strip).toBeVisible();
    await expect(switcher).toHaveAttribute("aria-expanded", "true");
    const original = (await tile.boundingBox())!;
    expect(await findUnnamedControls(grid)).toEqual([]);

    await switcher.click();
    await expect(strip).toBeHidden();
    await expect(switcher).toHaveAttribute("aria-expanded", "false");
    await expect
      .poll(async () => (await tile.boundingBox())!.width)
      .toBeGreaterThan(original.width);

    expect(await keyboardReachable(page, switcher)).toBe(true);
    await expect(switcher).toHaveCSS("opacity", "1");
    await page.keyboard.press("Enter");
    await expect(strip).toBeVisible();
  });
});

test.describe("Voice Channel Items", () => {
  test.beforeEach(async ({ page }) => {
    await mockTauriFullSessionWithVoice(page);
    await page.goto("/");
    await navigateToMainPage(page);
  });

  test("voice channels appear in sidebar with speaker icon", async ({ page }) => {
    // Voice channels use an SVG icon (createIcon("volume-2")) in .ch-icon span
    const voiceItems = page.locator(".channel-item.voice");
    await expect(voiceItems.first()).toBeVisible({ timeout: 5000 });
    // Should have at least 2 voice channels (Voice Chat, Music)
    await expect(voiceItems).toHaveCount(2);
    // Each voice channel item has an SVG icon in its .ch-icon span
    const firstIcon = voiceItems.first().locator(".ch-icon svg");
    await expect(firstIcon).toBeAttached();
  });

  test("voice channel shows channel name", async ({ page }) => {
    // Find channel item containing the voice icon, then check name
    const voiceChatName = page.locator(".ch-name", { hasText: "Voice Chat" });
    await expect(voiceChatName).toBeVisible();
  });

  test("voice widget shows when connected", async ({ page }) => {
    // Join through the real click path — the ready payload can no longer
    // pre-connect the local user (stale-voice cleanup would leave again).
    await joinVoiceChannelByName(page);
    const widget = page.locator(".voice-widget.visible");
    await expect(widget).toBeVisible({ timeout: 5000 });
  });

  test("voice widget shows connected users", async ({ page }) => {
    // Two remote users (2, 3) are in channel 10 from the ready payload;
    // joining adds the local user for a total of three.
    await joinVoiceChannelByName(page);
    const voiceUsers = page.locator(".voice-user-item");
    await expect(voiceUsers.first()).toBeVisible({ timeout: 5000 });
    await expect(voiceUsers).toHaveCount(3);
  });

  test("voice user item shows avatar", async ({ page }) => {
    const vuAvatar = page.locator(".vu-avatar").first();
    await expect(vuAvatar).toBeVisible({ timeout: 5000 });
  });

  test("muted user shows mute indicator", async ({ page }) => {
    // User 2 is muted in mock voice state
    const muteIcon = page.locator(".vu-muted");
    await expect(muteIcon.first()).toBeVisible({ timeout: 5000 });
  });

  test("voice widget shows channel name header", async ({ page }) => {
    await joinVoiceChannelByName(page);
    const channelName = page.locator(".vw-channel");
    await expect(channelName).toContainText("Voice Chat");
  });

  test("voice widget has disconnect control", async ({ page }) => {
    await joinVoiceChannelByName(page);
    const disconnectBtn = page.locator("button[aria-label='Disconnect']");
    await expect(disconnectBtn).toBeVisible({ timeout: 5000 });
  });

  test("mute button toggles active state on click", async ({ page }) => {
    await joinVoiceChannelByName(page);
    await expect(page.locator(".vw-controls")).toBeVisible({ timeout: 5000 });

    await expectUserBarToggle(page, "Mute");
  });

  test("deafen button toggles active state on click", async ({ page }) => {
    await joinVoiceChannelByName(page);
    await expect(page.locator(".vw-controls")).toBeVisible({ timeout: 5000 });

    await expectUserBarToggle(page, "Deafen");
  });

  test("all five voice control buttons are present", async ({ page }) => {
    await joinVoiceChannelByName(page);
    const controls = page.locator(".vw-controls");
    await expect(controls).toBeVisible({ timeout: 5000 });

    // Mute and deafen live in the user panel (WP 1D-1), the rest in the widget.
    const userBar = page.locator(".user-bar");
    await expect(userBar.locator("button[aria-label='Mute']")).toBeVisible();
    await expect(userBar.locator("button[aria-label='Deafen']")).toBeVisible();
    await expect(controls.locator("button[aria-label='Mute']")).toHaveCount(0);
    await expect(controls.locator("button[aria-label='Camera']")).toBeVisible();
    await expect(controls.locator("button[aria-label='Screenshare']")).toBeVisible();
    await expect(page.locator(".voice-widget button[aria-label='Disconnect']")).toBeVisible();
  });
});
