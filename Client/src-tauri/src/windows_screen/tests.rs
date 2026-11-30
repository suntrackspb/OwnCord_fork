use super::*;
use windows_sys::Win32::Graphics::Gdi::{GetStockObject, UpdateWindow, WHITE_BRUSH};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, RegisterClassW, ShowWindow, SW_SHOWNOACTIVATE,
    WNDCLASSW, WS_OVERLAPPEDWINDOW,
};

#[tokio::test]
#[ignore = "requires an interactive Windows desktop and a graphics adapter"]
async fn captures_pixels_from_the_selected_test_window() {
    blocking(|| {
        // A white top-level window owned by this test. Only this window's
        // item is opened. The monitor and other windows are never captured.
        let title = format!("OwnCord capture fixture {}", std::process::id());
        let wide: Vec<u16> = title.encode_utf16().chain(Some(0)).collect();
        // SAFETY: the title and class are nul-terminated. This
        // thread owns the test window until the guard destroys it.
        let hwnd = unsafe {
            let class = WNDCLASSW {
                lpfnWndProc: Some(DefWindowProcW),
                hbrBackground: GetStockObject(WHITE_BRUSH),
                lpszClassName: wide.as_ptr(),
                ..Default::default()
            };
            assert_ne!(RegisterClassW(&class), 0);
            CreateWindowExW(
                0,
                wide.as_ptr(),
                wide.as_ptr(),
                WS_OVERLAPPEDWINDOW,
                40,
                40,
                320,
                200,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null(),
            )
        };
        assert!(!hwnd.is_null());
        struct Window(windows_sys::Win32::Foundation::HWND);
        impl Drop for Window {
            fn drop(&mut self) {
                // SAFETY: creation, painting and destruction run on the owning thread.
                unsafe {
                    DestroyWindow(self.0);
                }
            }
        }
        let window = Window(hwnd);
        // SAFETY: paint the live white fixture before opening its capture.
        unsafe {
            ShowWindow(window.0, SW_SHOWNOACTIVATE);
            UpdateWindow(window.0);
        }
        let source = sources::enumerate()
            .unwrap()
            .into_iter()
            .find(|s| s.audio_label == format!("window:{}:0", hwnd as usize))
            .expect("fixture listed");
        let (width, height, rgb) =
            preview::snapshot(&source).expect("preview without a WGC session");
        let center = ((height / 2 * width + width / 2) * 3) as usize;
        assert_eq!(&rgb[center..center + 3], &[255; 3]);
        let mut capture = Capture::open(source).expect("open exact fixture");
        let mut pixels = Vec::new();
        for _ in 0..10 {
            pixels = capture
                .read(160, 90, 30, Duration::from_millis(300))
                .expect("read fixture");
            if !pixels.is_empty() {
                break;
            }
        }
        assert!(pixels.len() > 8);
        let w = u32::from_le_bytes(pixels[..4].try_into().unwrap()) as usize;
        let h = u32::from_le_bytes(pixels[4..8].try_into().unwrap()) as usize;
        let centre = 8 + (h / 2 * w + w / 2) * 4;
        assert_eq!(&pixels[centre..centre + 3], &[255, 255, 255]);
        Ok(())
    })
    .await
    .unwrap();
}
